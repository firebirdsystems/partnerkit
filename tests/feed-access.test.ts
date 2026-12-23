import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { sha256Hex } from "../src/tokens"
import { TOKEN, feedHarness, limiter, type FeedHarness } from "./helpers/feed-harness"

let h: FeedHarness

beforeEach(async () => {
  h = await feedHarness()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe("guards", () => {
  it("is 503 without a database", async () => {
    h.env = {}
    const r = await h.get("/feed/v1/summary")
    expect(r.status).toBe(503)
    expect(r.body).toEqual({ error: "Not configured." })
  })

  it("answers only GET", async () => {
    const r = await h.get("/feed/v1/summary", { method: "POST" })
    expect(r.status).toBe(405)
    expect(r.body).toEqual({ error: "Method not allowed." })
  })

  it("answers 401 with a Bearer challenge without a valid bearer token", async () => {
    for (const opts of [
      { token: null },
      { auth: `Basic ${TOKEN}` },
      { auth: `Bearer ${TOKEN}x` },
      { auth: `Bearer  ${TOKEN}` },
      { auth: "Bearer " },
    ]) {
      const r = await h.get("/feed/v1/summary", opts)
      expect(r.status, JSON.stringify(opts)).toBe(401)
      expect(r.headers.get("WWW-Authenticate")).toBe('Bearer realm="feed"')
      expect(r.body.error).toBe("A valid feed token is required: Authorization: Bearer <token>.")
    }
  })

  it("refuses a token that is unknown, revoked or a disabled partner's", async () => {
    await h.addToken(1, "r".repeat(43), { revoked_at: "2026-01-02T00:00:00.000Z" })
    await h.addToken(2, "d".repeat(43))
    for (const token of ["u".repeat(43), "r".repeat(43), "d".repeat(43)]) {
      expect((await h.get("/feed/v1/summary", { token })).status, token).toBe(401)
    }
  })

  it("limits requests without a valid token by IP", async () => {
    h.env.FEED_LIMITER = limiter((k) => k.startsWith("ip:"))
    const none = await h.get("/feed/v1/summary", { token: null, ip: "1.2.3.4" })
    expect(none.status).toBe(429)
    expect(none.body).toEqual({ error: "Too many requests." })
    const bad = await h.get("/feed/v1/summary", { token: "u".repeat(43), ip: "1.2.3.4" })
    expect(bad.status).toBe(429)
    expect((h.env.FEED_LIMITER as ReturnType<typeof limiter>).keys).toEqual(["ip:1.2.3.4", "ip:1.2.3.4"])
  })

  it("doesn't count a valid token against the IP's limit", async () => {
    h.env.FEED_LIMITER = limiter((k) => k.startsWith("ip:"))
    expect((await h.get("/feed/v1/summary", { ip: "1.2.3.4" })).status).toBe(200)
  })

  it("limits a valid token by the token's hash", async () => {
    const hash = await sha256Hex(TOKEN)
    const l = limiter((k) => k === `token:${hash}`)
    h.env.FEED_LIMITER = l
    const r = await h.get("/feed/v1/summary")
    expect(r.status).toBe(429)
    expect(r.body).toEqual({ error: "Too many requests." })
    expect(l.keys).toEqual([`token:${hash}`])
  })

  it("is 404 for other feed paths once authorized", async () => {
    const r = await h.get("/feed/v1/other")
    expect(r.status).toBe(404)
    expect(r.body).toEqual({ error: "Not found." })
  })
})

describe("last_used_at", () => {
  const lastUsed = async () =>
    (
      h.db.raw.prepare("SELECT last_used_at FROM feed_tokens WHERE token_hash = ?").get(await sha256Hex(TOKEN)) as {
        last_used_at: string | null
      }
    ).last_used_at

  it("is stamped on first use", async () => {
    await h.get("/feed/v1/summary")
    const first = await lastUsed()
    expect(first?.slice(0, 10)).toBe(new Date().toISOString().slice(0, 10))
  })

  it("is stamped again on the first use of a new day", async () => {
    h.db.raw.prepare("UPDATE feed_tokens SET last_used_at = '2020-01-01T23:59:59.000Z'").run()
    await h.get("/feed/v1/summary")
    expect((await lastUsed())?.slice(0, 10)).toBe(new Date().toISOString().slice(0, 10))
  })

  it("isn't written again the same day", async () => {
    const today = `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`
    h.db.raw.prepare("UPDATE feed_tokens SET last_used_at = ?").run(today)
    await h.get("/feed/v1/summary")
    expect(await lastUsed()).toBe(today)
  })
})

describe("a failed last_used_at stamp", () => {
  it("is logged without failing the request", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    h.env.DB = {
      ...h.db,
      prepare: (sql) =>
        sql.startsWith("UPDATE feed_tokens") ? h.db.prepare("UPDATE no_such_table SET x = 1") : h.db.prepare(sql),
    }
    expect((await h.get("/feed/v1/summary")).status).toBe(200)
    expect(error).toHaveBeenCalledWith("[feed] last_used_at update failed:", expect.stringContaining("no_such_table"))
  })
})

describe("a token revoking itself", () => {
  const live = async (token: string) =>
    (
      h.db.raw.prepare("SELECT revoked_at FROM feed_tokens WHERE token_hash = ?").get(await sha256Hex(token)) as {
        revoked_at: string | null
      }
    ).revoked_at === null

  it("revokes only the token the request carries", async () => {
    const other = "o".repeat(43)
    await h.addToken(1, other)
    const r = await h.get("/feed/v1/token", { method: "DELETE" })
    expect(r).toMatchObject({ status: 200, body: { revoked: true } })
    expect(await live(TOKEN)).toBe(false)
    expect(await live(other)).toBe(true)
    expect((await h.get("/feed/v1/summary")).status).toBe(401)
    expect((await h.get("/feed/v1/summary", { token: other })).status).toBe(200)
  })

  it("answers 401 for a revoked token, as for one that never existed", async () => {
    await h.get("/feed/v1/token", { method: "DELETE" })
    const stamp = h.db.raw.prepare("SELECT revoked_at FROM feed_tokens").get()
    const again = await h.get("/feed/v1/token", { method: "DELETE" })
    expect(again.status).toBe(401)
    expect(h.db.raw.prepare("SELECT revoked_at FROM feed_tokens").get()).toEqual(stamp)
    expect((await h.get("/feed/v1/token", { method: "DELETE", token: "n".repeat(43) })).status).toBe(401)
    expect((await h.get("/feed/v1/token", { method: "DELETE", token: null })).status).toBe(401)
  })

  it("takes only DELETE, on /feed/v1/token alone", async () => {
    expect((await h.get("/feed/v1/summary", { method: "DELETE" })).status).toBe(405)
    expect((await h.get("/feed/v1/token/", { method: "DELETE" })).status).toBe(405)
    expect((await h.get("/feed/v1/token", { method: "POST" })).status).toBe(405)
    // GET on the token path has nothing to return.
    expect((await h.get("/feed/v1/token")).status).toBe(404)
    expect(await live(TOKEN)).toBe(true)
  })

  // Whoever stole a token may be using up its limit. The owner must still be able to revoke it.
  it("works while the token's rate limit is used up", async () => {
    const lim = limiter((key) => key.startsWith("token:"))
    h.env.FEED_LIMITER = lim
    expect((await h.get("/feed/v1/summary")).status).toBe(429)
    expect((await h.get("/feed/v1/token", { method: "DELETE" })).status).toBe(200)
    expect(await live(TOKEN)).toBe(false)
    // The revoke didn't count against the token's limit. A second try carries a bad token, so it is limited by IP.
    expect(lim.keys.filter((k) => k.startsWith("token:"))).toHaveLength(1)
    expect((await h.get("/feed/v1/token", { method: "DELETE" })).status).toBe(401)
    expect(lim.keys.at(-1)).toBe("ip:9.9.9.9")
  })
})
