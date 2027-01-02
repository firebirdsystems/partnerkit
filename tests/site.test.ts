import { describe, expect, it } from "vitest"
import {
  captureKnownReferral,
  captureReferral,
  forgetReferral,
  readReferral,
  referralCode,
  withReferral,
} from "../src/site"

const page = (url: string, cookie?: string) => new Request(url, cookie ? { headers: { Cookie: cookie } } : {})

// Setting a domain cookie also expires the host-only cookie a visitor may still hold from before the domain was set.
const EXPIRE_HOST_ONLY = "ref=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax"

describe("referralCode", () => {
  it("lower-cases a code given in any case", () => {
    expect(referralCode("SARAH")).toBe("sarah")
    expect(referralCode("Sam-Pod_1")).toBe("sam-pod_1")
  })

  it("is null for anything that can't be a code", () => {
    expect(referralCode(" sarah ")).toBeNull()
    for (const bad of ["", "abc", "a b c d", "sarah!", "x".repeat(65), null, undefined, 7, {}])
      expect(referralCode(bad), String(bad)).toBeNull()
  })
})

describe("captureReferral", () => {
  it("takes the code from the link and sets a 60-day cookie", () => {
    expect(captureReferral(page("https://product.example/pricing?ref=SARAH&x=1"))).toEqual({
      code: "sarah",
      setCookies: ["ref=sarah; Path=/; Max-Age=5184000; HttpOnly; Secure; SameSite=Lax"],
      clicked: true,
    })
  })

  it("lets the latest link win over the cookie", () => {
    expect(captureReferral(page("https://product.example/?ref=dana1", "ref=sarah")).code).toBe("dana1")
  })

  it("falls back to the cookie when the link has no valid code", () => {
    for (const url of [
      "https://product.example/",
      "https://product.example/?ref=",
      "https://product.example/?ref=no%20good",
      "https://product.example/?REF=dana1",
    ]) {
      expect(captureReferral(page(url, "ref=sarah")), url).toEqual({ code: "sarah", setCookies: [], clicked: false })
    }
  })

  it("captures nothing from an invalid link code with no cookie", () => {
    expect(captureReferral(page("https://product.example/?ref=abc"))).toEqual({
      code: null,
      setCookies: [],
      clicked: false,
    })
  })

  it("uses the cookie name, parameter and days it is given", () => {
    const opts = { cookie: "cb_ref", days: 30, param: "via" }
    expect(captureReferral(page("https://product.example/?via=sarah&ref=other"), opts)).toEqual({
      code: "sarah",
      setCookies: ["cb_ref=sarah; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax"],
      clicked: true,
    })
    expect(captureReferral(page("https://product.example/", "ref=other; cb_ref=sarah"), opts).code).toBe("sarah")
  })

  describe("whether to count a click", () => {
    const visit = (url: string, init: RequestInit = {}) => captureReferral(new Request(url, init)).clicked
    const LINK = "https://product.example/?ref=sarah-spring"

    it("counts a visit by a link whose code the cookie doesn't hold", () => {
      expect(visit(LINK)).toBe(true)
      expect(visit(LINK, { headers: { Cookie: "ref=sarah" } })).toBe(true)
      expect(visit(LINK, { headers: { Cookie: "other=sarah-spring" } })).toBe(true)
    })

    it("doesn't count a reload, when the cookie already holds the code", () => {
      expect(visit(LINK, { headers: { Cookie: "ref=sarah-spring" } })).toBe(false)
      expect(visit("https://product.example/?ref=SARAH-Spring", { headers: { Cookie: "ref=sarah-spring" } })).toBe(
        false,
      )
    })

    it("doesn't count a page with no link, or a link with no valid code", () => {
      expect(visit("https://product.example/", { headers: { Cookie: "ref=sarah" } })).toBe(false)
      expect(visit("https://product.example/?ref=abc")).toBe(false)
    })

    it("doesn't count a browser fetching the page ahead of a visit", () => {
      const early: Record<string, string>[] = [
        { "Sec-Purpose": "prefetch" },
        { "Sec-Purpose": "prefetch;prerender" },
        { "Sec-Purpose": "Prerender" },
        { Purpose: "prefetch" },
      ]
      for (const headers of early) {
        const fetched = captureReferral(new Request(LINK, { headers }))
        expect(fetched.clicked, JSON.stringify(headers)).toBe(false)
        // The cookie is still set, so a sale is credited. The visit that follows, if any, isn't counted.
        expect(fetched.setCookies).toHaveLength(1)
      }
      expect(visit(LINK, { headers: { Purpose: "preview", "Sec-Purpose": "" } })).toBe(true)
    })

    it("counts only a GET", () => {
      expect(visit(LINK, { method: "POST" })).toBe(false)
      expect(visit(LINK, { method: "HEAD" })).toBe(false)
    })

    it("goes by the cookie and parameter it is given", () => {
      const opts = { cookie: "cb_ref", param: "via" }
      const at = (cookie: string) =>
        captureReferral(new Request("https://product.example/?via=sarah", { headers: { Cookie: cookie } }), opts)
          .clicked
      expect(at("ref=sarah")).toBe(true)
      expect(at("cb_ref=sarah")).toBe(false)
    })
  })

  it("sets the cookie for a whole domain when given one", () => {
    const opts = { domain: "Example.com" }
    expect(captureReferral(page("https://example.com/?ref=sarah"), opts).setCookies).toEqual([
      EXPIRE_HOST_ONLY,
      "ref=sarah; Path=/; Domain=example.com; Max-Age=5184000; HttpOnly; Secure; SameSite=Lax",
    ])
  })

  it("refuses a domain that isn't a plain host name", () => {
    for (const domain of [
      "",
      "example.com; Secure",
      ".example.com",
      "example",
      "exa mple.com",
      "https://example.com",
      "example.com/",
      "-a.com",
      "a..com",
    ]) {
      expect(() => captureReferral(page("https://p.example/"), { domain }), domain).toThrow(
        'domain must be a host name like "example.com"',
      )
      expect(() => forgetReferral({ domain }), domain).toThrow("domain must be a host name")
    }
  })

  it("accepts host names, subdomains included", () => {
    for (const domain of ["example.com", "shop.example.co.uk", "a-b.example.com", "x.com", "example.x.org"])
      expect(() => forgetReferral({ domain })).not.toThrow()
  })

  it("refuses a cookie name that isn't letters, digits, - or _", () => {
    expect(() => captureReferral(page("https://p.example/?ref=sarah"), { cookie: "a b" })).toThrow(
      "the name may only contain letters, digits, - or _",
    )
    expect(() => readReferral(page("https://p.example/"), { cookie: "a;b" })).toThrow("the name may only contain")
    expect(() => forgetReferral({ cookie: "" })).toThrow("the name may only contain")
  })

  it("refuses days that aren't a whole number, 1 or more", () => {
    for (const days of [0, -1, 1.5, NaN])
      expect(() => captureReferral(page("https://p.example/?ref=sarah"), { days })).toThrow(
        "days must be a whole number, 1 or more",
      )
  })

  it("accepts a single day", () => {
    expect(captureReferral(page("https://p.example/?ref=sarah"), { days: 1 }).setCookies[0]).toContain("Max-Age=86400;")
  })
})

describe("links from before, with another parameter", () => {
  // As docs/importing.md has it, for partners brought from Lemon Squeezy.
  const isPartner = async (code: string) => ["1234", "sarah"].includes(code)
  const capture = async (req: Request) => {
    const referral = await captureKnownReferral(req, isPartner)
    return referral.setCookies.length ? referral : captureKnownReferral(req, isPartner, { param: "aff" })
  }

  it.each([
    ["an old link", "?aff=1234", undefined, "1234", true],
    ["a new link", "?ref=sarah", undefined, "sarah", true],
    ["both, where ref counts", "?ref=sarah&aff=1234", undefined, "sarah", true],
    ["an old link beside another site's ref", "?ref=producthunt&aff=1234", undefined, "1234", true],
    ["an old link that is nobody's, keeping the cookie", "?aff=9999", "ref=sarah", "sarah", false],
    ["no link", "", "ref=1234", "1234", false],
  ])("takes %s", async (_, query, cookie, code, sets) => {
    const referral = await capture(page(`https://p.example/${query}`, cookie))
    expect(referral.code).toBe(code)
    expect(referral.setCookies.length > 0).toBe(sets)
  })
})

describe("captureKnownReferral", () => {
  const partners = (code: string) => (code === "sarah" || code === "dana1" ? { code, name: "P" } : null)

  it("captures a partner's code as captureReferral does", async () => {
    const req = page("https://p.example/?ref=DANA1", "ref=sarah")
    expect(await captureKnownReferral(req, partners)).toEqual(captureReferral(req))
  })

  it("accepts an async lookup", async () => {
    const req = page("https://p.example/?ref=DANA1", "ref=sarah")
    expect((await captureKnownReferral(req, async (c) => partners(c))).code).toBe("dana1")
  })

  // Other sites use ?ref= for their own purposes, such as ?ref=producthunt.
  it("ignores a link code that belongs to no partner", async () => {
    expect(await captureKnownReferral(page("https://p.example/?ref=producthunt", "ref=sarah"), partners)).toEqual({
      code: "sarah",
      setCookies: [],
      clicked: false,
    })
    expect(await captureKnownReferral(page("https://p.example/?ref=producthunt"), partners)).toEqual({
      code: null,
      setCookies: [],
      clicked: false,
    })
  })

  it("skips the lookup when the link has no valid code", async () => {
    const asked: string[] = []
    const ask = (code: string) => (asked.push(code), true)
    expect(await captureKnownReferral(page("https://p.example/", "ref=sarah"), ask)).toEqual({
      code: "sarah",
      setCookies: [],
      clicked: false,
    })
    expect(await captureKnownReferral(page("https://p.example/?ref=no%20good"), ask)).toEqual({
      code: null,
      setCookies: [],
      clicked: false,
    })
    expect(asked).toEqual([])
  })

  it("looks up the code in lower case", async () => {
    const asked: string[] = []
    const ask = (code: string) => (asked.push(code), true)
    await captureKnownReferral(page("https://p.example/?ref=SARAH"), ask)
    expect(asked).toEqual(["sarah"])
  })

  it("keeps the link's code when the lookup throws", async () => {
    const req = page("https://p.example/?ref=dana1", "ref=sarah")
    expect(
      await captureKnownReferral(req, () => {
        throw new Error("down")
      }),
    ).toEqual(captureReferral(req))
    expect(
      await captureKnownReferral(req, async () => {
        throw new Error("down")
      }),
    ).toEqual(captureReferral(req))
  })

  it("counts a click for a partner's code, and for a code it couldn't look up, but not for a stranger's", async () => {
    const link = () => page("https://p.example/?ref=dana1", "ref=sarah")
    expect((await captureKnownReferral(link(), partners)).clicked).toBe(true)
    expect((await captureKnownReferral(page("https://p.example/?ref=dana1", "ref=dana1"), partners)).clicked).toBe(
      false,
    )
    expect((await captureKnownReferral(page("https://p.example/?ref=producthunt"), partners)).clicked).toBe(false)
    const down = await captureKnownReferral(link(), () => {
      throw new Error("down")
    })
    expect(down.clicked).toBe(true)
  })

  it("uses the cookie name and parameter it is given", async () => {
    const opts = { cookie: "cb_ref", param: "via" }
    expect(
      await captureKnownReferral(page("https://p.example/?via=nobody1", "cb_ref=sarah; ref=dana1"), partners, opts),
    ).toEqual({ code: "sarah", setCookies: [], clicked: false })
  })
})

describe("readReferral", () => {
  it("finds the cookie among others by its exact name", () => {
    expect(readReferral(page("https://p.example/", "a=1; ref=Sarah ; b=2"))).toBe("sarah")
    expect(readReferral(page("https://p.example/", "xref=other1; ref2=other2; ref=sarah"))).toBe("sarah")
    expect(readReferral(page("https://p.example/", "preref=other1"))).toBeNull()
  })

  it("is null without a cookie", () => {
    expect(readReferral(page("https://p.example/"))).toBeNull()
  })

  it("is null for an empty value or one that can't be a code", () => {
    for (const cookie of ["ref=", "ref", "ref=a%20b", "ref=<script>", "=sarah"])
      expect(readReferral(page("https://p.example/", cookie)), cookie).toBeNull()
  })

  // A browser sends the older cookie first.
  it("takes the last valid value when the cookie is sent twice", () => {
    expect(readReferral(page("https://p.example/", "ref=sarah; ref=dana1"))).toBe("dana1")
    expect(readReferral(page("https://p.example/", "ref=sarah; ref="))).toBe("sarah")
    expect(readReferral(page("https://p.example/", "ref=no good; ref=dana1; other=x"))).toBe("dana1")
    expect(readReferral(page("https://p.example/", "ref=; ref=%%"))).toBeNull()
  })

  it("doesn't read a nameless cookie as the referral cookie", () => {
    // A cookie with no "=" is a bare value. The value "refer" must not match the cookie named "refe".
    expect(readReferral(page("https://p.example/", "refer"), { cookie: "refe" })).toBeNull()
  })

  it("reads a domain cookie on a subdomain", () => {
    const opts = { domain: "Example.com" }
    expect(readReferral(page("https://app.example.com/checkout", "ref=sarah"), opts)).toBe("sarah")
  })
})

describe("withReferral", () => {
  const pricing = () =>
    new Response("<p>pricing</p>", {
      status: 200,
      headers: { "Content-Type": "text/html", "Set-Cookie": "other=1" },
    })

  it("adds the cookie to a copy of the response", async () => {
    const sent = withReferral(pricing(), captureReferral(page("https://p.example/?ref=sarah")))
    expect(sent.headers.getSetCookie()).toEqual([
      "other=1",
      "ref=sarah; Path=/; Max-Age=5184000; HttpOnly; Secure; SameSite=Lax",
    ])
    expect(sent.status).toBe(200)
    expect(sent.headers.get("Content-Type")).toBe("text/html")
    expect(await sent.text()).toBe("<p>pricing</p>")
  })

  it("leaves the response it was given without the cookie", () => {
    const shared = pricing()
    const sent = withReferral(shared, captureReferral(page("https://p.example/?ref=sarah")))
    expect(sent).not.toBe(shared)
    expect(shared.headers.getSetCookie()).toEqual(["other=1"])
  })

  it("sends both cookies when the referral is for a whole domain", () => {
    const referral = captureReferral(page("https://example.com/?ref=sarah"), { domain: "Example.com" })
    const sent = withReferral(new Response("x"), referral)
    expect(sent.headers.getSetCookie()).toHaveLength(2)
  })

  // Otherwise a shared cache could hand one partner's cookie to every visitor.
  it("marks the copy private", () => {
    const referral = captureReferral(page("https://p.example/?ref=sarah"))
    for (const shared of ["public, s-maxage=3600", "max-age=600", null]) {
      const res = new Response("x", { headers: shared ? { "Cache-Control": shared } : {} })
      expect(withReferral(res, referral).headers.get("Cache-Control"), String(shared)).toBe("private, no-cache")
      expect(res.headers.get("Cache-Control")).toBe(shared)
    }
  })

  it("keeps a Cache-Control that is already private or no-store", () => {
    const referral = captureReferral(page("https://p.example/?ref=sarah"))
    for (const mine of [
      "private, max-age=60",
      "no-store",
      "PRIVATE",
      "max-age=60 , Private",
      'no-cache="a, b", no-store',
    ]) {
      expect(
        withReferral(new Response("x", { headers: { "Cache-Control": mine } }), referral).headers.get("Cache-Control"),
      ).toBe(mine)
    }
  })

  it("overrides a Cache-Control where private is qualified or part of another value", () => {
    const referral = captureReferral(page("https://p.example/?ref=sarah"))
    const leaky = [
      'private="X-Custom-Header", max-age=3600', // only that header is private
      "private=X-Custom-Header, public",
      'no-store="x", max-age=60',
      'no-cache="private, no-store", max-age=60', // the words are a quoted value
      'ext="a \\" , private", max-age=60', // an escaped quote doesn't end the value
      "max-age=60, x-private",
      "not-private",
    ]
    for (const shared of leaky) {
      expect(
        withReferral(new Response("x", { headers: { "Cache-Control": shared } }), referral).headers.get(
          "Cache-Control",
        ),
        shared,
      ).toBe("private, no-cache")
    }
  })

  it("removes the CDN headers that take precedence over Cache-Control", () => {
    const res = new Response("x", {
      headers: {
        "CDN-Cache-Control": "max-age=3600",
        "Cloudflare-CDN-Cache-Control": "max-age=60",
        "Surrogate-Control": "max-age=60",
        "Cache-Control": "private",
      },
    })
    const sent = withReferral(res, captureReferral(page("https://p.example/?ref=sarah")))
    for (const h of ["CDN-Cache-Control", "Cloudflare-CDN-Cache-Control", "Surrogate-Control"]) {
      expect(sent.headers.get(h), h).toBeNull()
      expect(res.headers.get(h), h).not.toBeNull()
    }
  })

  it("leaves caching alone when it adds no cookie", () => {
    const res = new Response("x", { headers: { "Cache-Control": "public, s-maxage=3600" } })
    expect(withReferral(res, captureReferral(page("https://p.example/"))).headers.get("Cache-Control")).toBe(
      "public, s-maxage=3600",
    )
  })

  it("passes a streamed body through without reading it", async () => {
    let pulled = 0
    const stream = new ReadableStream(
      {
        pull(c) {
          pulled++
          c.enqueue(new TextEncoder().encode("chunk"))
          if (pulled === 3) c.close()
        },
      },
      { highWaterMark: 0 },
    )
    const sent = withReferral(new Response(stream), captureReferral(page("https://p.example/?ref=sarah")))
    expect(pulled).toBe(0)
    expect(await sent.text()).toBe("chunkchunkchunk")
  })

  it("can be given a clone of a response the caller sends again", async () => {
    const kept = new Response("<p>pricing</p>")
    const referral = captureReferral(page("https://p.example/?ref=sarah"))
    expect(await withReferral(kept.clone(), referral).text()).toBe("<p>pricing</p>")
    expect(await withReferral(kept.clone(), referral).text()).toBe("<p>pricing</p>")
    expect(await kept.text()).toBe("<p>pricing</p>")
    expect(kept.headers.get("Set-Cookie")).toBeNull()
  })

  it("returns the same response when there is no cookie to set", () => {
    const res = new Response("x")
    expect(withReferral(res, captureReferral(page("https://p.example/", "ref=sarah")))).toBe(res)
  })
})

describe("forgetReferral", () => {
  it("expires the cookie under the same name and path", () => {
    expect(forgetReferral()).toEqual(["ref=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax"])
    expect(forgetReferral({ cookie: "hv_ref" })).toEqual(["hv_ref=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax"])
  })

  it("expires a domain cookie on the domain", () => {
    expect(forgetReferral({ domain: "Example.com" })).toEqual([
      EXPIRE_HOST_ONLY,
      "ref=; Path=/; Domain=example.com; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
    ])
  })
})
