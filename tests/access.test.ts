import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { accessEmail, clearAccessCache } from "../src/access"
import type { Env } from "../src/env"

const TEAM = "example.cloudflareaccess.com"
const AUD = "aud-tag-123"
const NOW = Date.parse("2026-06-01T12:00:00.000Z")
const NOW_S = NOW / 1000

const rsaKeyPair = async () =>
  (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair

const b64url = (data: Uint8Array | string) =>
  Buffer.from(data).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")

let keys: CryptoKeyPair
let other: CryptoKeyPair
let jwk: JsonWebKey
let otherJwk: JsonWebKey
let env: Env
/** What the certs endpoint serves; tests swap it to rotate keys. */
let served: Record<string, unknown>[]
let certsStatus: number
let fetches: { url: string; init?: RequestInit }[]

async function sign(header: Record<string, unknown>, payload: Record<string, unknown>, key = keys.privateKey) {
  const h = b64url(JSON.stringify(header))
  const p = b64url(JSON.stringify(payload))
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${h}.${p}`))
  return `${h}.${p}.${b64url(new Uint8Array(sig))}`
}

const claims = (over: Record<string, unknown> = {}) => ({
  aud: [AUD],
  iss: `https://${TEAM}`,
  email: "admin@works.example",
  exp: NOW_S + 600,
  ...over,
})

function token(over: Record<string, unknown> = {}, kid: unknown = "k1", key = keys.privateKey) {
  return sign({ alg: "RS256", kid, typ: "JWT" }, claims(over), key)
}

const req = (jwt?: string) =>
  new Request(
    "https://partners.works.example/admin",
    jwt === undefined ? {} : { headers: { "Cf-Access-Jwt-Assertion": jwt } },
  )

const check = (jwt?: string) => accessEmail(req(jwt), env)

beforeAll(async () => {
  keys = await rsaKeyPair()
  other = await rsaKeyPair()
  jwk = await crypto.subtle.exportKey("jwk", keys.publicKey)
  otherJwk = await crypto.subtle.exportKey("jwk", other.publicKey)
})

beforeEach(() => {
  clearAccessCache()
  vi.useFakeTimers({ toFake: ["Date"], now: NOW })
  env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD }
  served = [{ ...jwk, kid: "k1" }]
  certsStatus = 200
  fetches = []
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    fetches.push({ url: String(url), init })
    return new Response(JSON.stringify({ keys: served }), { status: certsStatus })
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("configuration and token shape", () => {
  it("returns the email of a valid token", async () => {
    expect(await check(await token())).toBe("admin@works.example")
  })

  it("fetches the team's certs once, with a timeout", async () => {
    await check(await token())
    expect(fetches).toHaveLength(1)
    expect(fetches[0].url).toBe(`https://${TEAM}/cdn-cgi/access/certs`)
    expect(fetches[0].init?.signal).toBeInstanceOf(AbortSignal)
  })

  it("is null without a team domain or audience", async () => {
    const jwt = await token()
    env = { ACCESS_AUD: AUD }
    expect(await check(jwt)).toBeNull()
    env = { ACCESS_TEAM_DOMAIN: TEAM }
    expect(await check(jwt)).toBeNull()
    env = { ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: AUD }
    expect(await check(jwt)).toBeNull()
    expect(fetches).toHaveLength(0)
  })

  it("is null without the Access header", async () => {
    expect(await check()).toBeNull()
    expect(await check("")).toBeNull()
    expect(fetches).toHaveLength(0)
  })

  it("is null for a token that isn't three parts", async () => {
    const [h, p, s] = (await token()).split(".")
    expect(await check(`${h}.${p}`)).toBeNull()
    expect(await check(`${h}.${p}.${s}.${s}`)).toBeNull()
    expect(fetches).toHaveLength(0)
  })

  it("is null for a header or payload that isn't base64url JSON", async () => {
    const [h, p, s] = (await token()).split(".")
    expect(await check(`${b64url("not json")}.${p}.${s}`)).toBeNull()
    expect(await check(`${h}.${b64url("{oops")}.${s}`)).toBeNull()
    expect(await check(`!!!.${p}.${s}`)).toBeNull()
    expect(fetches).toHaveLength(0)
  })

  it("is null unless the header says RS256 and names a kid", async () => {
    expect(await check(await sign({ alg: "HS256", kid: "k1" }, claims()))).toBeNull()
    expect(await check(await sign({ alg: "none", kid: "k1" }, claims()))).toBeNull()
    expect(await check(await sign({ kid: "k1" }, claims()))).toBeNull()
    expect(await check(await token({}, 1))).toBeNull()
    expect(await check(await sign({ alg: "RS256" }, claims()))).toBeNull()
    expect(fetches).toHaveLength(0)
  })
})

describe("signature", () => {
  it("is null for a token signed by a key Access doesn't publish", async () => {
    expect(await check(await token({}, "k1", other.privateKey))).toBeNull()
  })

  it("is null when the payload was changed after signing", async () => {
    const [h, , s] = (await token()).split(".")
    const forged = b64url(JSON.stringify(claims({ email: "attacker@example.com" })))
    expect(await check(`${h}.${forged}.${s}`)).toBeNull()
  })

  it("is null when the header was changed after signing", async () => {
    const [, p, s] = (await token()).split(".")
    const h2 = b64url(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT", x: 1 }))
    expect(await check(`${h2}.${p}.${s}`)).toBeNull()
  })

  it("uses the key named by the kid, not any published key", async () => {
    served = [
      { ...otherJwk, kid: "k2" },
      { ...jwk, kid: "k1" },
    ]
    expect(await check(await token({}, "k1"))).toBe("admin@works.example")
    expect(await check(await token({}, "k2", other.privateKey))).toBe("admin@works.example")
    // Signed with k1's key but naming k2: checked against k2, so refused.
    expect(await check(await token({}, "k2"))).toBeNull()
  })

  it("is null for a kid Access doesn't publish, even after refreshing", async () => {
    expect(await check(await token({}, "nope"))).toBeNull()
  })

  it("throws when the certs can't be fetched", async () => {
    certsStatus = 500
    await expect(check(await token())).rejects.toThrow("Access certs request returned 500")
  })
})

describe("claims", () => {
  it("accepts our audience as a list entry or a bare string", async () => {
    expect(await check(await token({ aud: ["x", AUD] }))).toBe("admin@works.example")
    expect(await check(await token({ aud: AUD }))).toBe("admin@works.example")
  })

  it("is null for another audience or none", async () => {
    expect(await check(await token({ aud: ["other"] }))).toBeNull()
    expect(await check(await token({ aud: "other" }))).toBeNull()
    expect(await check(await token({ aud: [] }))).toBeNull()
    expect(await check(await token({ aud: undefined }))).toBeNull()
    // A string that only contains ours doesn't match.
    expect(await check(await token({ aud: `${AUD}-x` }))).toBeNull()
  })

  it("is null for another issuer", async () => {
    expect(await check(await token({ iss: "https://evil.cloudflareaccess.com" }))).toBeNull()
    expect(await check(await token({ iss: TEAM }))).toBeNull()
    expect(await check(await token({ iss: undefined }))).toBeNull()
  })

  it("accepts a token through its expiry second", async () => {
    expect(await check(await token({ exp: NOW_S }))).toBe("admin@works.example")
    expect(await check(await token({ exp: NOW_S - 1 }))).toBeNull()
    // Later in the same second.
    vi.setSystemTime(NOW + 999)
    expect(await check(await token({ exp: NOW_S }))).toBe("admin@works.example")
    vi.setSystemTime(NOW + 1000)
    expect(await check(await token({ exp: NOW_S }))).toBeNull()
  })

  it("is null without a numeric expiry", async () => {
    expect(await check(await token({ exp: undefined }))).toBeNull()
    expect(await check(await token({ exp: String(NOW_S + 600) }))).toBeNull()
  })

  it("allows one minute of clock skew on not-before", async () => {
    expect(await check(await token({ nbf: NOW_S + 60 }))).toBe("admin@works.example")
    expect(await check(await token({ nbf: NOW_S + 61 }))).toBeNull()
    expect(await check(await token({ nbf: NOW_S - 10 }))).toBe("admin@works.example")
    // A non-numeric nbf is ignored.
    expect(await check(await token({ nbf: String(NOW_S + 1000) }))).toBe("admin@works.example")
  })

  it("is null without a non-empty string email", async () => {
    expect(await check(await token({ email: undefined }))).toBeNull()
    expect(await check(await token({ email: "" }))).toBeNull()
    expect(await check(await token({ email: 42 }))).toBeNull()
    expect(await check(await token({ email: ["admin@works.example"] }))).toBeNull()
  })
})

describe("certs cache", () => {
  it("reuses the certs for an hour, then fetches them again", async () => {
    const jwt = await token({ exp: NOW_S + 7200 })
    expect(await check(jwt)).not.toBeNull()
    vi.setSystemTime(NOW + 60 * 60_000 - 1)
    expect(await check(jwt)).not.toBeNull()
    expect(fetches).toHaveLength(1)
    vi.setSystemTime(NOW + 60 * 60_000)
    expect(await check(jwt)).not.toBeNull()
    expect(fetches).toHaveLength(2)
  })

  it("doesn't reuse one team's certs for another", async () => {
    expect(await check(await token())).not.toBeNull()
    env = { ACCESS_TEAM_DOMAIN: "other.cloudflareaccess.com", ACCESS_AUD: AUD }
    await check(await token({ iss: "https://other.cloudflareaccess.com" }))
    expect(fetches.map((f) => f.url)).toEqual([
      `https://${TEAM}/cdn-cgi/access/certs`,
      "https://other.cloudflareaccess.com/cdn-cgi/access/certs",
    ])
  })

  it("refetches for an unknown kid, so a rotated-in key works at once", async () => {
    expect(await check(await token())).not.toBeNull()
    vi.setSystemTime(NOW + 5 * 60_000)
    served = [
      { ...jwk, kid: "k1" },
      { ...otherJwk, kid: "k2" },
    ]
    expect(await check(await token({}, "k2", other.privateKey))).toBe("admin@works.example")
    expect(fetches).toHaveLength(2)
    // The refreshed certs are cached like any others.
    expect(await check(await token({}, "k2", other.privateKey))).toBe("admin@works.example")
    expect(fetches).toHaveLength(2)
  })

  it("refetches for unknown kids at most once a minute", async () => {
    expect(await check(await token())).not.toBeNull()
    expect(fetches).toHaveLength(1)
    // A just-filled cache isn't refetched for a made-up kid.
    expect(await check(await token({}, "made-up"))).toBeNull()
    vi.setSystemTime(NOW + 60_000 - 1)
    expect(await check(await token({}, "made-up"))).toBeNull()
    expect(fetches).toHaveLength(1)
    vi.setSystemTime(NOW + 60_000)
    expect(await check(await token({}, "made-up"))).toBeNull()
    expect(fetches).toHaveLength(2)
    // That refetch restarts the minute.
    vi.setSystemTime(NOW + 90_000)
    expect(await check(await token({}, "made-up"))).toBeNull()
    expect(fetches).toHaveLength(2)
  })

  it("fetches once for an unknown kid on an empty cache", async () => {
    expect(await check(await token({}, "made-up"))).toBeNull()
    expect(fetches).toHaveLength(1)
  })

  it("starts over after clearAccessCache", async () => {
    expect(await check(await token())).not.toBeNull()
    clearAccessCache()
    expect(await check(await token())).not.toBeNull()
    expect(fetches).toHaveLength(2)
  })
})

describe("key cache", () => {
  it("imports a key once and reuses it", async () => {
    const importKey = vi.spyOn(crypto.subtle, "importKey")
    expect(await check(await token())).not.toBeNull()
    expect(await check(await token())).not.toBeNull()
    expect(importKey).toHaveBeenCalledTimes(1)
  })

  it("imports again when the key material behind a kid changes", async () => {
    const importKey = vi.spyOn(crypto.subtle, "importKey")
    expect(await check(await token())).not.toBeNull()
    // Access swapped the key behind k1 (the cache expired).
    vi.setSystemTime(NOW + 61 * 60_000)
    served = [{ ...otherJwk, kid: "k1" }]
    const jwt = await token({ exp: NOW_S + 7200 }, "k1", other.privateKey)
    expect(await check(jwt)).toBe("admin@works.example")
    expect(importKey).toHaveBeenCalledTimes(2)
  })

  it("holds at most 17 keys, then starts over", async () => {
    served = Array.from({ length: 18 }, (_, i) => ({ ...jwk, kid: `k${i}` }))
    const importKey = vi.spyOn(crypto.subtle, "importKey")
    for (let i = 0; i < 17; i++) expect(await check(await token({}, `k${i}`))).not.toBeNull()
    expect(importKey).toHaveBeenCalledTimes(17)
    // k0 is still cached.
    expect(await check(await token({}, "k0"))).not.toBeNull()
    expect(importKey).toHaveBeenCalledTimes(17)
    // An 18th clears the cache first, so k0 is imported again.
    expect(await check(await token({}, "k17"))).not.toBeNull()
    expect(importKey).toHaveBeenCalledTimes(18)
    expect(await check(await token({}, "k0"))).not.toBeNull()
    expect(importKey).toHaveBeenCalledTimes(19)
  })

  it("doesn't keep a key that failed to import", async () => {
    served = [{ kty: "EC", kid: "bad", n: jwk.n, e: "AQAB" }]
    const importKey = vi.spyOn(crypto.subtle, "importKey")
    await expect(check(await token({}, "bad"))).rejects.toThrow()
    await Promise.resolve()
    await expect(check(await token({}, "bad"))).rejects.toThrow()
    expect(importKey).toHaveBeenCalledTimes(2)
  })
})
