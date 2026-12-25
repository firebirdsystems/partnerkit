import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { checkProgram, configure, program } from "../src/config"
import { APPROVAL_TTL_MS, ASKS_PER_DAY, ASK_GAP_MS, clearGrants } from "../src/connect"
import { revokeAccess } from "../src/partner-data"
import service from "../src/service"
import { KEYS_RETRY_MS, KEYS_TTL_MS, MAX_LIFE_MS, clearSiteKeys } from "../src/signed"
import { sha256Hex } from "../src/tokens"
import { GRANT, SITE, ecKeyPair, site, type Site } from "./helpers/connect-harness"
import { limiter } from "./helpers/feed-harness"
import { ORIGIN, count, harness, location, type Harness } from "./helpers/portal-harness"
import { loadSchema, problems } from "./helpers/schema"

const EXAMPLE = program()
const NOW = Date.parse("2026-06-01T12:00:00.000Z")
const GRANTS = "/connect/v1/grants"
const SUMMARY = "/feed/v1/summary"
const OTHER = "h".repeat(43)

let keys: CryptoKeyPair
let stranger: CryptoKeyPair
let h: Harness
let s: Site
let partner: number

beforeAll(async () => {
  keys = await ecKeyPair()
  stranger = await ecKeyPair()
})

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW })
  clearSiteKeys()
  configure({ ...EXAMPLE, connect: [SITE] })
  h = harness()
  partner = h.addPartner()
  s = await site(keys)
  vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
  configure(EXAMPLE)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const signed = async (
  method: string,
  path: string,
  claims?: Record<string, unknown>,
  opts?: Parameters<Site["auth"]>[3],
) =>
  h.call(path, {
    method,
    headers: { Authorization: await s.auth(method, path.split("?")[0], claims, opts), "CF-Connecting-IP": "9.9.9.9" },
  })
const ask = (claims: Record<string, unknown> = {}) =>
  signed("POST", GRANTS, { email: "sarah@example.com", grant: GRANT, ...claims })
const read = (claims: Record<string, unknown> = {}, opts?: Parameters<Site["auth"]>[3]) =>
  signed("GET", SUMMARY, { grant: GRANT, ...claims }, opts)
const approvalLinks = () =>
  h.email.sent.flatMap((m) => m.text.match(/https:\/\/\S+\/portal\/connect\/[A-Za-z0-9_-]{43}/g) ?? [])
const approvalPath = () => new URL(approvalLinks().at(-1)!).pathname
/** Asks and approves, leaving a live grant. */
async function connect(claims: Record<string, unknown> = {}) {
  await ask(claims)
  expect((await h.post(approvalPath())).status).toBe(200)
}
const grants = () =>
  h.db.raw.prepare("SELECT partner_id, site, approved_at FROM grants ORDER BY approved_at, partner_id").all()
const requests = () =>
  h.db.raw.prepare("SELECT partner_id, site, asked_at, closed_at FROM grant_requests ORDER BY rowid").all()
const later = (ms: number) => vi.setSystemTime(Date.now() + ms)

describe("the config's connect", () => {
  const check = (connect: unknown) => () => checkProgram({ ...EXAMPLE, connect: connect as string[] })

  it("takes a short list of https origins", () => {
    expect(check([SITE])).not.toThrow()
    expect(check([])).not.toThrow()
    expect(check(Array.from({ length: 5 }, (_, i) => `https://s${i}.example`))).not.toThrow()
  })

  it("refuses anything that isn't exactly an origin", () => {
    for (const bad of [
      SITE,
      [`${SITE}/`],
      [`${SITE}/path`],
      ["http://partnerkit.example"],
      ["partnerkit.example"],
      [1],
    ])
      expect(check(bad), JSON.stringify(bad)).toThrow("connect must be a list of up to 5 https origins")
    expect(check(Array.from({ length: 6 }, (_, i) => `https://s${i}.example`))).toThrow("connect must be")
  })
})

describe("a signed request", () => {
  it("is accepted from a site the config allows", async () => {
    expect((await ask()).status).toBe(202)
    expect(s.fetches).toHaveLength(1)
    expect(s.fetches[0].url).toBe(`${SITE}/.well-known/jwks.json`)
    expect(s.fetches[0].init?.redirect).toBe("manual")
    expect(s.fetches[0].init?.signal).toBeInstanceOf(AbortSignal)
  })

  it("is refused from a site the config doesn't allow, without fetching its keys", async () => {
    const res = await ask({ iss: "https://elsewhere.example" })
    expect(res.status).toBe(401)
    expect(res.headers.get("Cache-Control")).toBe("no-store")
    expect(s.fetches).toHaveLength(0)
    expect((await ask({ iss: 7 })).status).toBe(401)
  })

  it("is refused without ES256 and a kid", async () => {
    expect((await signed("POST", GRANTS, { email: "sarah@example.com", grant: GRANT }, { alg: "none" })).status).toBe(
      401,
    )
    expect((await signed("POST", GRANTS, { email: "sarah@example.com", grant: GRANT }, { kid: 7 })).status).toBe(401)
    expect(s.fetches).toHaveLength(0)
  })

  it("is refused when signed by a key the site doesn't publish", async () => {
    const res = await signed("POST", GRANTS, { email: "sarah@example.com", grant: GRANT }, { key: stranger.privateKey })
    expect(res.status).toBe(401)
    expect(requests()).toEqual([])
  })

  it("is refused when its claims were changed after signing", async () => {
    const [head, , sig] = (await s.auth("POST", GRANTS, { email: "sarah@example.com", grant: GRANT })).split(".")
    const forged = Buffer.from(
      JSON.stringify({
        iss: SITE,
        aud: ORIGIN,
        htm: "POST",
        htu: `${ORIGIN}${GRANTS}`,
        exp: NOW / 1000 + 60,
        email: "x@example.com",
        grant: GRANT,
      }),
    ).toString("base64url")
    const res = await h.call(GRANTS, { method: "POST", headers: { Authorization: `${head}.${forged}.${sig}` } })
    expect(res.status).toBe(401)
  })

  it("is refused when it isn't a JWT, or its parts aren't JSON", async () => {
    for (const auth of ["Bearer a.b", "Bearer !!.!!.!!", "Bearer e30.bm9wZQ.c2ln", "Basic x"])
      expect((await h.call(GRANTS, { method: "POST", headers: { Authorization: auth } })).status, auth).toBe(401)
    expect((await h.call(GRANTS, { method: "POST" })).status).toBe(401)
  })

  it("is refused when made for another program, method or address", async () => {
    expect((await ask({ aud: "https://partners.other.example" })).status).toBe(401)
    expect((await ask({ aud: [ORIGIN] })).status).toBe(401)
    expect((await ask({ htm: "DELETE" })).status).toBe(401)
    expect((await ask({ htu: `${ORIGIN}${SUMMARY}` })).status).toBe(401)
    expect(requests()).toEqual([])
  })

  it("ignores the query when matching the address", async () => {
    expect((await signed("POST", `${GRANTS}?x=1`, { email: "sarah@example.com", grant: GRANT })).status).toBe(202)
  })

  it("works through its expiry second and no later, and can't be made to last", async () => {
    const exp = NOW / 1000
    expect((await ask({ exp })).status).toBe(202)
    expect((await ask({ exp: exp - 1 })).status).toBe(401)
    expect((await ask({ exp: exp + MAX_LIFE_MS / 1000 })).status).toBe(202)
    expect((await ask({ exp: exp + MAX_LIFE_MS / 1000 + 1 })).status).toBe(401)
    expect((await ask({ exp: undefined })).status).toBe(401)
    expect((await ask({ exp: String(exp + 60) })).status).toBe(401)
  })

  it("answers 503 when the site's keys can't be fetched or read", async () => {
    s.status = 500
    const res = await ask()
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: "The site's keys couldn't be fetched." })
    s.status = 200
    s.served = "nope" as never
    expect((await ask()).status).toBe(503)
    expect((await read()).status).toBe(503)
  })

  it("asks for keys it couldn't fetch once in ten seconds, whoever is asking", async () => {
    s.status = 500
    await ask()
    await read()
    await signed("POST", GRANTS, { email: "sarah@example.com", grant: GRANT }, { kid: "made-up" })
    expect(s.fetches).toHaveLength(1)
    s.status = 200
    later(KEYS_RETRY_MS - 1)
    expect((await ask()).status).toBe(503)
    later(1)
    expect((await ask()).status).toBe(202)
    expect(s.fetches).toHaveLength(2)
  })

  it("goes on using the keys it has when a made-up kid makes a refresh fail", async () => {
    await ask()
    later(60_000)
    s.status = 500
    expect((await read({}, { kid: "made-up" })).status).toBe(503)
    expect((await read()).status).toBe(403)
  })

  it("is limited per address while the keys can't be fetched", async () => {
    s.status = 500
    h.env = { ...h.env, FEED_LIMITER: limiter((key) => key === "ip:9.9.9.9") }
    expect((await ask()).status).toBe(429)
    expect((await read()).status).toBe(429)
  })

  it("is refused, not an error, when a part is JSON but no object, or the signature isn't base64", async () => {
    const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url")
    const [head, claims] = (await s.auth("GET", SUMMARY, { grant: GRANT })).split(".")
    for (const auth of [`Bearer ${part(null)}.${part(null)}.eA`, `${head}.${part(null)}.eA`, `${head}.${claims}.a`]) {
      for (const [method, path] of [
        ["GET", SUMMARY],
        ["POST", GRANTS],
      ])
        expect((await h.call(path, { method, headers: { Authorization: auth } })).status, `${path} ${auth}`).toBe(401)
    }
  })

  it("refuses a key set that is too long", async () => {
    s.served = [...s.served, { kid: "pad", x: "a".repeat(70_000) }]
    expect((await ask()).status).toBe(503)
  })

  it("uses only P-256 keys, and the one the kid names", async () => {
    const other = await crypto.subtle.exportKey("jwk", stranger.publicKey)
    s.served = [
      { ...other, kid: "k1" },
      { ...s.served[0], kid: "k2" },
      { kid: "k3", kty: "RSA", n: "x", e: "AQAB" },
    ]
    expect((await ask()).status).toBe(401)
    expect((await signed("POST", GRANTS, { email: "sarah@example.com", grant: GRANT }, { kid: "k2" })).status).toBe(202)
    expect((await signed("POST", GRANTS, { email: "sarah@example.com", grant: GRANT }, { kid: "k3" })).status).toBe(401)
  })

  it("skips a broken key in the set, and takes the first of two with one name", async () => {
    const other = await crypto.subtle.exportKey("jwk", stranger.publicKey)
    s.served = [
      null as never,
      { kid: "bad", kty: "EC", crv: "P-256", x: "AA", y: "AA" },
      ...s.served,
      { ...other, kid: "k1" },
    ]
    expect((await read({}, { kid: "bad" })).status).toBe(401)
    expect((await ask()).status).toBe(202)
  })

  it("keeps a site's keys for ten minutes, then fetches them again", async () => {
    await ask()
    later(KEYS_TTL_MS - 1)
    await ask()
    expect(s.fetches).toHaveLength(1)
    later(1)
    await ask()
    expect(s.fetches).toHaveLength(2)
  })

  it("stops accepting a withdrawn key once the keys are fetched again", async () => {
    await ask()
    s.served = [{ ...(await crypto.subtle.exportKey("jwk", stranger.publicKey)), kid: "k1" }]
    expect((await ask()).status).toBe(202)
    later(KEYS_TTL_MS)
    expect((await ask()).status).toBe(401)
  })

  it("refetches for an unknown kid, at most once a minute", async () => {
    await ask()
    s.served = [...s.served, { ...s.served[0], kid: "k2" }]
    const k2 = () => signed("POST", GRANTS, { email: "sarah@example.com", grant: GRANT }, { kid: "k2" })
    expect((await k2()).status).toBe(401)
    expect(s.fetches).toHaveLength(1)
    later(60_000)
    expect((await k2()).status).toBe(202)
    expect(s.fetches).toHaveLength(2)
  })
})

describe("POST /connect/v1/grants", () => {
  it("isn't a route in a program that allows no site", async () => {
    configure(EXAMPLE)
    const res = await ask()
    expect(res.status).toBe(404)
    expect(s.fetches).toHaveLength(0)
  })

  it("answers 503 without a database, and 405 to other methods", async () => {
    const wrong = await signed("GET", GRANTS, { grant: GRANT })
    expect(wrong.status).toBe(405)
    expect(await wrong.json()).toEqual({ error: "Method not allowed." })
    h.env = { ...h.env, DB: undefined }
    const res = await ask()
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: "Not configured." })
  })

  it("emails an active partner a link, and stores the request as waiting", async () => {
    const res = await ask()
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ asked: true })
    expect(res.headers.get("Cache-Control")).toBe("no-store")
    expect(h.email.sent).toHaveLength(1)
    const mail = h.email.sent[0]
    expect(mail.to).toBe("sarah@example.com")
    expect(mail.subject).toBe("partnerkit.example asked to show your Example Works earnings")
    expect(mail.text).toContain("Hi Sarah,")
    expect(mail.text).toContain(`${ORIGIN}/portal/connect/`)
    expect(grants()).toEqual([])
    expect(requests()).toEqual([
      { partner_id: partner, site: SITE, asked_at: new Date(NOW).toISOString(), closed_at: null },
    ])
    // Only hashes are stored.
    const row = h.db.raw.prepare("SELECT id_hash, token_hash FROM grant_requests").get() as Record<string, string>
    expect(row.id_hash).toBe(await sha256Hex(GRANT))
    expect(row.token_hash).toBe(await sha256Hex(approvalPath().split("/").at(-1)!))
  })

  it("answers the same for an address that is no partner's, and sends nothing", async () => {
    const partnerAnswer = await ask()
    const strangerAnswer = await ask({ email: "nobody@example.com", grant: OTHER })
    expect(strangerAnswer.status).toBe(partnerAnswer.status)
    expect(await strangerAnswer.text()).toBe(await partnerAnswer.text())
    expect(console.error).not.toHaveBeenCalled()
    expect(h.email.sent).toHaveLength(1)
    expect(requests()).toHaveLength(1)
  })

  it("sends nothing to a partner who is pending or disabled", async () => {
    h.addPartner({ email: "p@example.com", status: "pending", code: "pend" })
    h.addPartner({ email: "d@example.com", status: "disabled", code: "disa" })
    expect((await ask({ email: "p@example.com" })).status).toBe(202)
    expect((await ask({ email: "d@example.com", grant: OTHER })).status).toBe(202)
    expect(h.email.sent).toHaveLength(0)
    expect(requests()).toEqual([])
  })

  it("finds the partner whatever the case of the address", async () => {
    await ask({ email: " Sarah@Example.com " })
    expect(h.email.sent).toHaveLength(1)
  })

  it("needs an email address and a grant id of the right shape", async () => {
    expect((await ask({ email: undefined })).status).toBe(400)
    expect((await ask({ email: "not an address" })).status).toBe(400)
    expect((await ask({ grant: undefined })).status).toBe(400)
    expect((await ask({ grant: "short" })).status).toBe(400)
    expect((await ask({ grant: 7 })).status).toBe(400)
    expect(h.email.sent).toHaveLength(0)
  })

  it("sends one email for a grant in five minutes, while its link works", async () => {
    await ask()
    later(ASK_GAP_MS - 1)
    await ask()
    expect(h.email.sent).toHaveLength(1)
    // Given up, so the link in the inbox is no use: a new one goes at once.
    await signed("DELETE", GRANTS, { grant: GRANT })
    await ask()
    expect(h.email.sent).toHaveLength(2)
    expect((await h.post(approvalPath())).status).toBe(200)
  })

  it("sends the email again for the same grant after the gap, and either link approves it, once", async () => {
    await ask()
    const first = approvalPath()
    later(ASK_GAP_MS)
    await ask()
    expect(h.email.sent).toHaveLength(2)
    expect((await h.post(first)).status).toBe(200)
    expect((await h.post(approvalPath())).status).toBe(400)
    expect((await read()).status).toBe(200)
  })

  it("doesn't ask again for a grant that is already approved", async () => {
    await connect()
    later(ASK_GAP_MS)
    await ask()
    expect(h.email.sent).toHaveLength(1)
    expect((await read()).status).toBe(200)
  })

  it("gives a grant id asked for two partners to the first who approves", async () => {
    h.addPartner({ email: "dan@example.com", code: "dann", name: "Dan" })
    await ask()
    later(ASK_GAP_MS)
    await ask({ email: "dan@example.com" })
    const [sarahs, dans] = approvalLinks().map((l) => new URL(l).pathname)
    expect((await h.post(sarahs)).status).toBe(200)
    expect((await h.post(dans)).status).toBe(400)
    expect(grants()).toMatchObject([{ partner_id: partner }])
    later(ASK_GAP_MS)
    await ask({ email: "dan@example.com" })
    expect(h.email.sent).toHaveLength(2)
  })

  it("approves nothing under a grant id another site's grant already has", async () => {
    await ask()
    const { id_hash } = h.db.raw.prepare("SELECT id_hash FROM grant_requests").get() as { id_hash: string }
    const dan = h.addPartner({ email: "dan@example.com", code: "dann", name: "Dan" })
    h.db.raw
      .prepare("INSERT INTO grants (id_hash, partner_id, site, approved_at) VALUES (?, ?, 'https://other.example', ?)")
      .run(id_hash, dan, new Date(NOW).toISOString())
    expect((await h.post(approvalPath())).status).toBe(400)
    expect(grants()).toMatchObject([{ partner_id: dan, site: "https://other.example" }])
  })

  it("sends no email for a grant id that is another partner's or site's, whatever each may read", async () => {
    const dan = h.addPartner({ email: "dan@example.com", code: "dann", name: "Dan" })
    const taken = h.db.raw.prepare("INSERT INTO grants (id_hash, partner_id, site, approved_at) VALUES (?, ?, ?, 'a')")
    for (const [owner, site] of [
      [dan, SITE],
      [partner, "https://other.example"],
    ] as const) {
      h.db.raw.exec("DELETE FROM grants")
      taken.run(await sha256Hex(GRANT), owner, site)
      expect((await ask({ scope: "campaigns" })).status).toBe(202)
    }
    expect(h.email.sent).toHaveLength(0)
  })

  it("sends one partner five approval emails a day at most", async () => {
    for (let i = 0; i < ASKS_PER_DAY + 2; i++) {
      await ask()
      later(ASK_GAP_MS)
    }
    expect(h.email.sent).toHaveLength(ASKS_PER_DAY)
    later(24 * 3_600_000)
    await ask()
    expect(h.email.sent).toHaveLength(ASKS_PER_DAY + 1)
  })

  it("holds to five a day whatever grant ids the site uses, and however it gives them up", async () => {
    for (let i = 0; i < ASKS_PER_DAY + 3; i++) {
      const grant = String(i).repeat(43)
      await ask({ grant })
      if (i % 2) await signed("DELETE", GRANTS, { grant })
      later(ASK_GAP_MS)
    }
    expect(h.email.sent).toHaveLength(ASKS_PER_DAY)
  })

  it("counts the emails of the last day, not every one the grant ever had", async () => {
    for (let i = 0; i < ASKS_PER_DAY + 2; i++) {
      await ask()
      later(20 * 3_600_000)
      await clearGrants(h.env)
    }
    expect(h.email.sent).toHaveLength(ASKS_PER_DAY + 2)
  })

  it("leaves the earlier link working when a second email can't be sent", async () => {
    await ask()
    later(ASK_GAP_MS)
    const send = h.email.send
    h.email.send = async () => {
      throw new Error("down")
    }
    await ask()
    h.email.send = send
    expect(requests()).toHaveLength(1)
    expect((await h.post(approvalPath())).status).toBe(200)
    expect((await read()).status).toBe(200)
  })

  it("ends the links for a grant id the site has replaced, even when the limit stops the new email", async () => {
    for (let i = 0; i < ASKS_PER_DAY; i++) {
      await ask()
      later(ASK_GAP_MS)
    }
    await ask({ grant: OTHER })
    expect(h.email.sent).toHaveLength(ASKS_PER_DAY)
    for (const link of approvalLinks()) expect((await h.post(new URL(link).pathname)).status).toBe(400)
  })

  it("doesn't let two requests at the same moment close each other", async () => {
    await Promise.all([ask(), ask({ grant: OTHER })])
    expect(h.email.sent).toHaveLength(2)
    expect(requests().filter((r) => (r as { closed_at: string | null }).closed_at === null)).toHaveLength(1)
  })

  it("forgets the request if the email can't be sent, so asking again works at once", async () => {
    h.email.send = async () => {
      throw new Error("down")
    }
    await ask()
    expect(requests()).toEqual([])
  })

  it("limits bad requests per address and good ones per site", async () => {
    const feed = limiter((key) => key === "ip:9.9.9.9")
    h.env = { ...h.env, FEED_LIMITER: feed }
    expect((await ask({ aud: "https://other.example" })).status).toBe(429)
    expect((await ask()).status).toBe(202)
    expect(feed.keys).toEqual(["ip:9.9.9.9", `connect:${SITE}`])
    h.env = { ...h.env, FEED_LIMITER: limiter((key) => key === `connect:${SITE}`) }
    expect((await ask({ grant: OTHER })).status).toBe(429)
    expect(h.email.sent).toHaveLength(1)
  })
})

it("says what is wrong with a request", async () => {
  const said = async (res: Promise<Response>) => ((await (await res).json()) as { error: string }).error
  expect(await said(ask({ aud: "https://other.example" }))).toBe(
    "A request signed by a site this program allows is required.",
  )
  expect(await said(ask({ grant: undefined }))).toBe("The request names no grant.")
  expect(await said(ask({ email: undefined }))).toBe("The request names no email address.")
  const get = await signed("GET", GRANTS)
  expect(get.headers.get("Allow")).toBe("POST, DELETE")
  configure(EXAMPLE)
  expect(await said(ask())).toBe("Not found.")
})

describe("the approval link", () => {
  beforeEach(async () => {
    await ask()
  })

  it("shows what is asked and a button, and approves nothing when opened", async () => {
    const res = await h.call(approvalPath())
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain("Show your earnings on partnerkit.example?")
    expect(html).toContain("Example Works partner")
    expect(html).toContain(
      `<form class="stack" method="post" action="${approvalPath()}"><button>Approve</button></form>`,
    )
    expect(html).toContain("<title>Connect · Example Works Partners</title>")
    expect((await read()).status).toBe(403)
  })

  it("approves on the button, needing no session, and links back to the site", async () => {
    const res = await h.post(approvalPath())
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain("partnerkit.example can now show your Example Works earnings.")
    expect(html).toContain(`<a href="${SITE}/connect/return">Go back to partnerkit.example</a>`)
    expect(grants()).toMatchObject([{ approved_at: new Date(NOW).toISOString() }])
    expect(requests()).toMatchObject([{ closed_at: new Date(NOW).toISOString() }])
  })

  it("works once", async () => {
    await h.post(approvalPath())
    const again = await h.post(approvalPath())
    expect(again.status).toBe(400)
    expect(await again.text()).toContain("That link has expired or was already used.")
    expect((await h.call(approvalPath())).status).toBe(400)
  })

  it("refuses a post from another origin", async () => {
    expect((await h.post(approvalPath(), {}, { origin: "https://evil.example" })).status).toBe(403)
    expect((await read()).status).toBe(403)
  })

  it("works for a day and no longer", async () => {
    later(APPROVAL_TTL_MS - 1)
    expect((await h.call(approvalPath())).status).toBe(200)
    later(1)
    const lapsed = await h.call(approvalPath())
    expect(lapsed.status).toBe(400)
    const html = await lapsed.text()
    expect(html).toContain("<title>Connect · Example Works Partners</title>")
    expect(html).toContain('<a href="/portal">Open the partner portal</a>')
    expect((await h.post(approvalPath())).status).toBe(400)
    expect(grants()).toEqual([])
  })

  it("stops working when the partner is disabled, or the site leaves the config", async () => {
    h.db.raw.prepare("UPDATE partners SET status = 'disabled'").run()
    expect((await h.call(approvalPath())).status).toBe(400)
    expect((await h.post(approvalPath())).status).toBe(400)
    h.db.raw.prepare("UPDATE partners SET status = 'active'").run()
    configure({ ...EXAMPLE, connect: ["https://elsewhere.example"] })
    expect((await h.call(approvalPath())).status).toBe(400)
    expect((await h.post(approvalPath())).status).toBe(400)
  })

  it("stops working when the site asks again under another grant id", async () => {
    const first = approvalPath()
    h.addPartner({ email: "dan@example.com", code: "dann", name: "Dan" })
    await ask({ email: "dan@example.com", grant: "d".repeat(43) })
    const dans = approvalPath()
    later(ASK_GAP_MS)
    await ask({ grant: OTHER })
    expect((await h.post(first)).status).toBe(400)
    expect(grants()).toEqual([])
    // Another partner's request is left alone.
    expect((await h.post(dans)).status).toBe(200)
    expect((await h.post(approvalPath())).status).toBe(200)
    expect((await read({ grant: OTHER })).status).toBe(200)
  })

  it("approves once when pressed twice at the same moment", async () => {
    const path = approvalPath()
    const both = await Promise.all([h.post(path), h.post(path)])
    expect(both.map((r) => r.status).sort()).toEqual([200, 400])
    expect(grants()).toHaveLength(1)
  })

  it("is refused for a token nobody was sent", async () => {
    expect((await h.post(`/portal/connect/${"z".repeat(43)}`)).status).toBe(400)
  })

  it("ends the partner's other grants to the same site, and no one else's", async () => {
    const dan = h.addPartner({ email: "dan@example.com", code: "dann", name: "Dan" })
    await ask({ email: "dan@example.com", grant: "d".repeat(43) })
    await h.post(approvalPath())
    await h.post(new URL(approvalLinks()[0]).pathname)
    later(ASK_GAP_MS)
    await ask({ grant: OTHER })
    expect(grants()).toMatchObject([{ partner_id: partner }, { partner_id: dan }])
    expect((await read()).status).toBe(200)
    await h.post(approvalPath())
    expect(grants().map((g) => (g as { partner_id: number }).partner_id)).toEqual([dan, partner])
    expect((await read()).status).toBe(403)
    expect((await read({ grant: OTHER })).status).toBe(200)
    expect((await read({ grant: "d".repeat(43) })).status).toBe(200)
  })
})

describe("reading the feed with a grant", () => {
  it("gives the summary a feed token gives, in the feed's schema", async () => {
    await connect()
    const res = await read()
    expect(res.status).toBe(200)
    expect(res.headers.get("Cache-Control")).toBe("no-store")
    const body = (await res.json()) as { products: { product: string }[] }
    expect(problems((loadSchema("feed-v1").$defs as Record<string, Record<string, unknown>>).summary!, body)).toEqual(
      [],
    )
    expect(body.products.map((p) => p.product)).toEqual(["cadence", "harbor"])
  })

  it("reads nothing before the partner approves, and says the same as for no grant", async () => {
    await ask()
    const waiting = await read()
    const unknown = await read({ grant: OTHER })
    expect(waiting.status).toBe(403)
    expect(await waiting.json()).toEqual({ error: "No live grant." })
    expect(await unknown.text()).toBe(JSON.stringify({ error: "No live grant." }))
  })

  it("reads the summary and nothing else", async () => {
    await connect()
    for (const [method, path] of [
      ["GET", "/feed/v1/commissions"],
      ["DELETE", "/feed/v1/token"],
      ["GET", "/feed/v1/other"],
    ]) {
      const res = await signed(method, path, { grant: GRANT })
      expect(res.status, path).toBe(403)
      expect(await res.json()).toEqual({
        error: "A grant reads /feed/v1/summary and /feed/v1/campaigns, and nothing else.",
      })
    }
  })

  it("is refused without a grant id, or from a site that didn't get the grant", async () => {
    await connect()
    expect((await read({ grant: undefined })).status).toBe(401)
    configure({ ...EXAMPLE, connect: [SITE, "https://second.example"] })
    expect((await read({ iss: "https://second.example" })).status).toBe(403)
  })

  it("stops when the partner is disabled, or the site leaves the config", async () => {
    await connect()
    h.db.raw.prepare("UPDATE partners SET status = 'disabled'").run()
    expect((await read()).status).toBe(403)
    h.db.raw.prepare("UPDATE partners SET status = 'active'").run()
    expect((await read()).status).toBe(200)
    configure(EXAMPLE)
    expect((await read()).status).toBe(401)
  })

  it("records the day it was last used, once a day", async () => {
    await connect()
    const used = () =>
      (h.db.raw.prepare("SELECT last_used_at FROM grants").get() as { last_used_at: string }).last_used_at
    await read()
    expect(used()).toBe(new Date(NOW).toISOString())
    later(3_600_000)
    await read()
    expect(used()).toBe(new Date(NOW).toISOString())
    later(24 * 3_600_000)
    await read()
    expect(used()).toBe(new Date(Date.now()).toISOString())
  })

  it("is limited per grant, and a bad request per address", async () => {
    await connect()
    const hash = await sha256Hex(GRANT)
    const feed = limiter((key) => key === `grant:${hash}`)
    h.env = { ...h.env, FEED_LIMITER: feed }
    expect((await read()).status).toBe(429)
    expect(feed.keys).toEqual([`grant:${hash}`])
    h.env = { ...h.env, FEED_LIMITER: limiter((key) => key === "ip:9.9.9.9") }
    expect((await read({ aud: "https://other.example" })).status).toBe(429)
    expect((await read()).status).toBe(200)
    // One that isn't live is limited too.
    h.env = { ...h.env, FEED_LIMITER: limiter((key) => key.startsWith("grant:")) }
    expect((await read({ grant: OTHER })).status).toBe(429)
  })

  it("leaves feed tokens working as before", async () => {
    const res = await h.call(SUMMARY, { headers: { Authorization: `Bearer ${"a".repeat(43)}` } })
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: "A valid feed token is required: Authorization: Bearer <token>." })
  })
})

describe("asking to read campaigns too", () => {
  const CAMPAIGNS = "/feed/v1/campaigns"
  const readCampaigns = (claims: Record<string, unknown> = {}) => signed("GET", CAMPAIGNS, { grant: GRANT, ...claims })
  const scopes = () =>
    (h.db.raw.prepare("SELECT scope FROM grants ORDER BY approved_at").all() as { scope: string }[]).map((g) => g.scope)
  const asked = () =>
    (h.db.raw.prepare("SELECT scope FROM grant_requests ORDER BY rowid").all() as { scope: string }[]).map(
      (r) => r.scope,
    )

  it("takes a grant with no scope as totals only, which can't read campaigns", async () => {
    await connect()
    expect(scopes()).toEqual(["totals"])
    expect((await read()).status).toBe(200)
    const res = await readCampaigns()
    expect(res.status).toBe(403)
    expect(res.headers.get("Cache-Control")).toBe("no-store")
    expect(await res.json()).toEqual({ error: "The partner hasn't let this site read their campaigns." })
  })

  it("leaves a grant from before there were scopes as totals only", async () => {
    // As 0002_grants.sql made them: the column's default fills in.
    h.db.raw
      .prepare("INSERT INTO grants (id_hash, partner_id, site, approved_at) VALUES (?, ?, ?, ?)")
      .run(await sha256Hex(GRANT), partner, SITE, "2026-01-01T00:00:00.000Z")
    expect((await read()).status).toBe(200)
    expect((await readCampaigns()).status).toBe(403)
  })

  it("says what is asked for in the email and on the approval page", async () => {
    await ask({ scope: "campaigns" })
    expect(asked()).toEqual(["campaigns"])
    const mail = h.email.sent.at(-1)!
    expect(mail.subject).toBe("partnerkit.example asked to show your Example Works earnings and campaigns")
    expect(mail.text).toContain("and how each of your campaigns did. If that was you,")
    expect(mail.text).toContain(
      "would be able to read your earnings totals here and your results by campaign, with each campaign's name and code, and nothing else.",
    )
    const html = await (await h.call(approvalPath())).text()
    expect(html).toContain("<h1>Show your earnings and campaigns on partnerkit.example?</h1>")
    expect(html).toContain("partner, and how each of your campaigns did.</p>")
    expect(html).toContain(
      "It would read your earnings totals for each product, and your results by campaign: each campaign's name and code, with its clicks, new customers, sales and earnings. It can't",
    )
  })

  it("words a totals request as before", async () => {
    await ask({ scope: "totals" })
    expect(asked()).toEqual(["totals"])
    expect(h.email.sent.at(-1)!.subject).toBe("partnerkit.example asked to show your Example Works earnings")
    expect(h.email.sent.at(-1)!.text).toContain("would be able to read your earnings totals here and nothing else.")
    const html = await (await h.call(approvalPath())).text()
    expect(html).toContain("<h1>Show your earnings on partnerkit.example?</h1>")
    expect(html).toContain(
      "It would read your earnings totals for each product: what you've earned, what is held, what is payable and what has been paid out. It can't",
    )
    expect(html).not.toContain("campaign")
  })

  it("reads the summary and the campaigns once approved, in the feed's schema", async () => {
    await connect({ scope: "campaigns" })
    expect(scopes()).toEqual(["campaigns"])
    expect((await read()).status).toBe(200)
    const res = await readCampaigns()
    expect(res.status).toBe(200)
    expect(res.headers.get("Cache-Control")).toBe("no-store")
    const body = await res.json()
    expect(problems((loadSchema("feed-v1").$defs as Record<string, Record<string, unknown>>).campaigns!, body)).toEqual(
      [],
    )
    // Still nothing else.
    expect((await signed("GET", "/feed/v1/commissions", { grant: GRANT })).status).toBe(403)
  })

  it("says so on the page that approves", async () => {
    await ask({ scope: "campaigns" })
    expect(await (await h.post(approvalPath())).text()).toContain(
      "partnerkit.example can now show your Example Works earnings and campaigns.",
    )
  })

  it("refuses a scope it doesn't know, and sends nothing", async () => {
    for (const scope of ["everything", "", null, 7, ["campaigns"]]) {
      const res = await ask({ scope })
      expect(res.status, JSON.stringify(scope)).toBe(400)
      expect(await res.json()).toEqual({ error: 'scope is "totals" or "campaigns".' })
    }
    expect(h.email.sent).toHaveLength(0)
    expect(requests()).toEqual([])
  })

  it("asks again, under the same grant id, to add campaigns to a grant that reads totals", async () => {
    await connect()
    expect((await ask({ scope: "campaigns" })).status).toBe(202)
    expect(h.email.sent).toHaveLength(2)
    // Until the partner agrees, the grant reads what it did.
    expect((await read()).status).toBe(200)
    expect((await readCampaigns()).status).toBe(403)
    later(1000)
    expect((await h.post(approvalPath())).status).toBe(200)
    expect(grants()).toHaveLength(1)
    expect(grants()).toMatchObject([{ approved_at: new Date(NOW + 1000).toISOString() }])
    expect(scopes()).toEqual(["campaigns"])
    expect((await readCampaigns()).status).toBe(200)
  })

  it("adds campaigns under a new grant id too, ending the old grant", async () => {
    await connect()
    await ask({ scope: "campaigns", grant: OTHER })
    await h.post(approvalPath())
    expect(scopes()).toEqual(["campaigns"])
    expect((await readCampaigns()).status).toBe(403)
    expect((await readCampaigns({ grant: OTHER })).status).toBe(200)
  })

  it("doesn't ask again for what a live grant already reads", async () => {
    await connect({ scope: "campaigns" })
    await ask({ scope: "campaigns" })
    // Campaigns covers totals.
    await ask({ scope: "totals" })
    await ask()
    expect(h.email.sent).toHaveLength(1)
    expect(scopes()).toEqual(["campaigns"])
  })

  it("sends an email for each of two scopes at once, and holds each to one in five minutes", async () => {
    await ask()
    await ask({ scope: "campaigns" })
    await ask({ scope: "campaigns" })
    await ask()
    expect(asked()).toEqual(["totals", "campaigns"])
    later(ASK_GAP_MS)
    await ask({ scope: "campaigns" })
    expect(asked()).toEqual(["totals", "campaigns", "campaigns"])
  })

  it("grants what the link pressed asked for, and a link that adds campaigns still works after", async () => {
    await ask()
    const totals = approvalPath()
    await ask({ scope: "campaigns" })
    const campaigns = approvalPath()
    expect((await h.post(totals)).status).toBe(200)
    expect(scopes()).toEqual(["totals"])
    expect((await h.post(campaigns)).status).toBe(200)
    expect(scopes()).toEqual(["campaigns"])
    // Neither works twice.
    expect((await h.post(campaigns)).status).toBe(400)
    expect((await h.post(totals)).status).toBe(400)
  })

  it("ends a waiting campaigns link when the partner disconnects the site", async () => {
    await ask()
    const totals = approvalPath()
    await ask({ scope: "campaigns" })
    const campaigns = approvalPath()
    await h.post(totals)
    const cookie = await h.signIn()
    const ref = (h.db.raw.prepare("SELECT substr(id_hash, 1, 16) AS ref FROM grants").get() as { ref: string }).ref
    await h.post("/portal/connect/revoke", { ref }, { cookie })
    expect(grants()).toEqual([])
    expect((await h.post(campaigns)).status).toBe(400)
    expect(grants()).toEqual([])
  })

  it("ends a totals link once campaigns are agreed to, so it can't take them away", async () => {
    await ask()
    const totals = approvalPath()
    await ask({ scope: "campaigns" })
    expect((await h.post(approvalPath())).status).toBe(200)
    expect((await h.post(totals)).status).toBe(400)
    expect(scopes()).toEqual(["campaigns"])
  })

  it("counts every such email towards the day's five", async () => {
    for (let n = 0; n < ASKS_PER_DAY + 2; n++) {
      await ask({ scope: n % 2 ? "campaigns" : "totals" })
      later(ASK_GAP_MS)
    }
    expect(h.email.sent).toHaveLength(ASKS_PER_DAY)
  })

  it("shows on the Account page what each site reads", async () => {
    await connect({ scope: "campaigns" })
    const cookie = await h.signIn()
    const html = await (await h.call("/portal/account", { cookie })).text()
    expect(html).toContain("<th>Site</th><th>Reads</th><th>Connected</th>")
    expect(html).toContain("<td>partnerkit.example</td><td>Totals and campaigns</td><td>2026-06-01</td>")
  })

  it("tells sites which scopes it knows", async () => {
    const res = await service.fetch(new Request(`${ORIGIN}/.well-known/partner-program.json`), h.env, {
      waitUntil() {},
    })
    expect(((await res.json()) as { connect: { scopes: string[] } }).connect.scopes).toEqual(["totals", "campaigns"])
  })
})

describe("ending a grant", () => {
  beforeEach(async () => {
    await connect()
  })

  it("is given up by the site with DELETE, which answers the same when there is none", async () => {
    const res = await signed("DELETE", GRANTS, { grant: GRANT })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ revoked: true })
    expect(grants()).toEqual([])
    expect((await read()).status).toBe(403)
    const again = await signed("DELETE", GRANTS, { grant: GRANT })
    expect([again.status, await again.json()]).toEqual([200, { revoked: true }])
    expect((await signed("DELETE", GRANTS, {})).status).toBe(400)
  })

  it("can't be given up by another site", async () => {
    configure({ ...EXAMPLE, connect: [SITE, "https://second.example"] })
    await signed("DELETE", GRANTS, { grant: GRANT, iss: "https://second.example" })
    expect(grants()).toHaveLength(1)
  })

  it("is listed on the portal's Account page, where the partner disconnects it", async () => {
    const cookie = await h.signIn()
    await read()
    const html = await (await h.call("/portal/account", { cookie })).text()
    expect(html).toContain("<h2>Connected sites</h2>")
    expect(html).toContain("<td>partnerkit.example</td><td>Totals</td><td>2026-06-01</td><td>2026-06-01</td>")
    expect(html).toContain('<div class="table" tabindex="0"><table><thead><tr><th>Site</th>')
    const ref = /name="ref" value="([0-9a-f]{16})"><button class="secondary">Disconnect/.exec(html)![1]
    expect(ref).toBe((await sha256Hex(GRANT)).slice(0, 16))

    const res = await h.post("/portal/connect/revoke", { ref }, { cookie })
    expect(location(res)).toBe("/portal/account?msg=Disconnected. That site can no longer read your earnings.")
    expect((await read()).status).toBe(403)
    const twice = await h.post("/portal/connect/revoke", { ref }, { cookie })
    expect(location(twice)).toBe("/portal/account?err=That site was already disconnected.")
  })

  it("says a site hasn't read yet, and none are connected", async () => {
    const cookie = await h.signIn()
    expect(await (await h.call("/portal/account", { cookie })).text()).toContain("<td>not read yet</td>")
    await signed("DELETE", GRANTS, { grant: GRANT })
    const html = await (await h.call("/portal/account", { cookie })).text()
    expect(html).toContain("<h2>Connected sites</h2>")
    expect(html).toMatch(/until you approve it from an email we send you\.<\/p>\n<p class="muted">None\.<\/p>/)
  })

  it("links to each allowed site that isn't connected, naming this program", async () => {
    const cookie = await h.signIn()
    const start = `<a href="${SITE}/connect/start?program=partners.works.example">Connect partnerkit.example</a>`
    // Connected already: nothing to start.
    expect(await (await h.call("/portal/account", { cookie })).text()).not.toContain("/connect/start")
    await signed("DELETE", GRANTS, { grant: GRANT })
    const html = await (await h.call("/portal/account", { cookie })).text()
    expect(html).toContain(`<p class="muted">None.</p>\n<p>${start}</p>`)
    expect(html).toContain(
      "It shows what you earn here beside your other programs. Sign in there as sarah@example.com,",
    )

    configure({ ...EXAMPLE, connect: [SITE, "https://elsewhere.example"] })
    // One connected: only the other is offered.
    await ask({ grant: OTHER })
    await h.post(approvalPath())
    const one = await (await h.call("/portal/account", { cookie })).text()
    expect(one).not.toContain(start)
    expect(one).toContain(">Connect elsewhere.example</a></p>")
    await signed("DELETE", GRANTS, { grant: OTHER })
    const two = await (await h.call("/portal/account", { cookie })).text()
    expect(two).toContain(
      `${start} · <a href="https://elsewhere.example/connect/start?program=partners.works.example">Connect elsewhere.example</a>`,
    )
    expect(two).toContain("Each shows what you earn here")
  })

  it("leaves the Account page as it was in a program that allows no site", async () => {
    const cookie = await h.signIn()
    await signed("DELETE", GRANTS, { grant: GRANT })
    configure(EXAMPLE)
    expect(await (await h.call("/portal/account", { cookie })).text()).not.toContain("Connected sites")
  })

  it("can't be disconnected by another partner, by a short ref, or without a session", async () => {
    h.addPartner({ email: "dan@example.com", code: "dann", name: "Dan" })
    const dan = await h.signIn("dan@example.com")
    const ref = (await sha256Hex(GRANT)).slice(0, 16)
    await h.post("/portal/connect/revoke", { ref }, { cookie: dan })
    const sarah = await h.signIn()
    await h.post("/portal/connect/revoke", { ref: "" }, { cookie: sarah })
    await h.post("/portal/connect/revoke", { ref: ref.slice(0, 8) }, { cookie: sarah })
    expect((await h.post("/portal/connect/revoke", { ref })).status).toBe(403)
    expect(grants()).toHaveLength(1)
  })

  it("doesn't list or disconnect a request still waiting", async () => {
    later(ASK_GAP_MS)
    await ask({ grant: OTHER })
    const cookie = await h.signIn()
    const html = await (await h.call("/portal/account", { cookie })).text()
    expect(html.match(/Disconnect</g)).toHaveLength(1)
    await h.post("/portal/connect/revoke", { ref: (await sha256Hex(OTHER)).slice(0, 16) }, { cookie })
    expect(grants()).toHaveLength(1)
    expect((await h.post(approvalPath())).status).toBe(200)
  })

  it("ends with the partner's feed tokens: on an email change or when they are disabled", async () => {
    later(ASK_GAP_MS)
    await ask({ grant: OTHER })
    await h.db.batch(revokeAccess(h.db, partner))
    expect(grants()).toHaveLength(1)
    await h.db.batch(revokeAccess(h.db, partner, { feedAt: new Date().toISOString() }))
    expect(grants()).toEqual([])
    expect((await h.post(approvalPath())).status).toBe(400)
  })

  it("ends when the admin disables the partner, and doesn't come back when they are re-enabled", async () => {
    h.db.raw.prepare("UPDATE partners SET status = 'disabled'").run()
    await h.db.batch(revokeAccess(h.db, partner, { feedAt: new Date().toISOString() }))
    h.db.raw.prepare("UPDATE partners SET status = 'active'").run()
    expect((await read()).status).toBe(403)
  })
})

describe("the daily run", () => {
  it("drops emails once they no longer count, and keeps live grants", async () => {
    await connect()
    later(ASK_GAP_MS)
    await ask({ grant: OTHER })
    later(APPROVAL_TTL_MS - 1)
    await clearGrants(h.env)
    expect(requests()).toHaveLength(1)
    later(1)
    await clearGrants(h.env)
    expect(requests()).toEqual([])
    expect(grants()).toHaveLength(1)
  })

  it("ends grants to a site taken out of the config, so putting it back revives none", async () => {
    await connect()
    configure({ ...EXAMPLE, connect: ["https://elsewhere.example"] })
    const cookie = await h.signIn()
    expect(await (await h.call("/portal/account", { cookie })).text()).not.toContain("partnerkit.example")
    await clearGrants(h.env)
    configure({ ...EXAMPLE, connect: [SITE] })
    expect((await read()).status).toBe(403)
    expect(count(h, "SELECT COUNT(*) AS n FROM grants")).toBe(0)
  })

  it("does so from the Worker's cron, in a program that allows no site too", async () => {
    await connect()
    configure(EXAMPLE)
    await service.scheduled({}, h.env, { waitUntil() {} })
    expect(grants()).toEqual([])
  })
})

describe("the program description", () => {
  const description = async () =>
    (await h.call("/.well-known/partner-program.json")).json() as Promise<Record<string, unknown>>

  it("names the sites allowed and where they ask", async () => {
    const d = await description()
    expect(d.connect).toEqual({ url: `${ORIGIN}/connect/v1/grants`, sites: [SITE], scopes: ["totals", "campaigns"] })
    expect(problems(loadSchema("partner-program"), d)).toEqual([])
  })

  it("says nothing of it in a program that allows none", async () => {
    configure({ ...EXAMPLE, connect: [] })
    expect(await description()).not.toHaveProperty("connect")
    configure(EXAMPLE)
    expect(await description()).not.toHaveProperty("connect")
  })
})
