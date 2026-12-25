import { describe, expect, it } from "vitest"
import {
  back,
  banner,
  day,
  errorPage,
  esc,
  money,
  page,
  percent,
  percentNumber,
  redirect,
  stateLabel,
  stateText,
  table,
} from "../src/html"

describe("esc", () => {
  it("escapes every HTML-significant character as a numeric reference", () => {
    expect(esc(`<a href="x" title='y'>&</a>`)).toBe("&#60;a href=&#34;x&#34; title=&#39;y&#39;&#62;&#38;&#60;/a&#62;")
  })

  it("escapes every occurrence, not only the first", () => {
    expect(esc("<<>>")).toBe("&#60;&#60;&#62;&#62;")
  })

  it("leaves other text alone", () => {
    expect(esc("Plain text, 100% café / ok")).toBe("Plain text, 100% café / ok")
  })

  it("renders null and undefined as empty", () => {
    expect(esc(null)).toBe("")
    expect(esc(undefined)).toBe("")
  })

  it("renders other values as strings", () => {
    expect(esc(0)).toBe("0")
    expect(esc(false)).toBe("false")
  })
})

describe("money", () => {
  it("formats cents in the currency's units", () => {
    expect(money(1234, "usd")).toBe("$12.34")
    expect(money(1234, "USD")).toBe("$12.34")
    expect(money(-500, "usd")).toBe("-$5.00")
  })

  it("uses each currency's own number of minor digits", () => {
    expect(money(500, "jpy")).toBe("¥500")
    expect(money(200050, "huf")).toMatch(/^HUF\s2,000\.50$/)
    expect(money(1234, "kwd")).toMatch(/^KWD\s1\.234$/)
  })

  it("formats correctly when the cached formatter is reused", () => {
    expect(money(100, "eur")).toBe("€1.00")
    expect(money(250, "eur")).toBe("€2.50")
  })

  it("falls back to plain digits and the escaped code when Intl refuses it", () => {
    expect(money(1234, "u<")).toBe("12.34 U&#60;")
  })
})

describe("percent", () => {
  it("shows basis points as a percentage without grouping", () => {
    expect(percentNumber(2250)).toBe("22.5")
    expect(percentNumber(3000)).toBe("30")
    expect(percentNumber(1)).toBe("0.01")
    expect(percentNumber(12345678)).toBe("123456.78")
    expect(percent(2250)).toBe("22.5%")
  })
})

describe("day", () => {
  it("is the date part of an ISO time, or empty", () => {
    expect(day("2026-03-04T05:06:07.000Z")).toBe("2026-03-04")
    expect(day(null)).toBe("")
    expect(day("")).toBe("")
  })
})

describe("page", () => {
  const example = () =>
    page("A <b>", "<p>body</p>", {
      nav: [
        ["/x?a=1&b=2", "Go <now>"],
        ["/y", "Y"],
      ],
      brand: "Br&nd",
    })

  it("renders an escaped title, brand and nav", async () => {
    const res = example()
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain("<title>A &#60;b&#62;</title>")
    expect(html).toContain("<strong>Br&#38;nd</strong>")
    expect(html).toContain(`<a href="/x?a=1&#38;b=2">Go &#60;now&#62;</a><a href="/y">Y</a></nav>`)
    expect(html).toContain("<main><p>body</p></main>")
    expect(html).not.toContain("<script")
    expect(html).toContain("<main><p>body</p></main></body></html>")
    expect(html.startsWith("<!doctype html>")).toBe(true)
  })

  it("sends security headers", () => {
    const res = example()
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8")
    expect(res.headers.get("Cache-Control")).toBe("no-store")
    expect(res.headers.get("X-Frame-Options")).toBe("DENY")
    expect(res.headers.get("Referrer-Policy")).toBe("same-origin")
    expect(res.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    )
  })

  it("allows same-origin scripts only when a script is given", async () => {
    const res = page("T", "", { nav: [], brand: "B", script: '/s.js?x="', status: 404 })
    expect(res.status).toBe(404)
    expect(await res.text()).toContain(`<script src="/s.js?x=&#34;" defer></script></body>`)
    expect(res.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    )
  })
})

describe("table", () => {
  it("says None for no rows", () => {
    expect(table(["A"], [])).toBe(`<p class="muted">None.</p>`)
  })

  it("renders escaped headers, raw cell HTML and numeric columns", () => {
    const html = table(
      ["Name <x>", "Amount"],
      [
        ["<b>a</b>", "1"],
        ["c", "2"],
      ],
      [1],
    )
    expect(html).toContain(`<th>Name &#60;x&#62;</th><th class="num">Amount</th>`)
    expect(html).toContain(`<tr><td><b>a</b></td><td class="num">1</td></tr><tr><td>c</td><td class="num">2</td></tr>`)
  })

  it("has no numeric columns by default", () => {
    expect(table(["A", "B"], [["1", "2"]])).not.toContain("num")
  })

  it("can be reached by the keyboard, to scroll it on a narrow screen", () => {
    expect(table(["A"], [["1"]])).toMatch(/^<div class="table" tabindex="0"><table>/)
  })
})

describe("errorPage", () => {
  it("is a public page with the escaped message and a back link", async () => {
    const res = errorPage("Oops", "Bad <input>", { href: "/back?a&b", label: "Try <again>" }, 400)
    expect(res.status).toBe(400)
    const html = await res.text()
    expect(html).toContain(`<p class="msg err">Bad &#60;input&#62;</p>`)
    expect(html).toContain(`<p><a href="/back?a&#38;b">Try &#60;again&#62;</a></p>`)
    expect(html).toContain("<strong>Example Works Partners</strong></nav>")
  })
})

describe("redirect and back", () => {
  it("redirects with 303 and extra headers", () => {
    const res = redirect("/x", { "Set-Cookie": "a=b" })
    expect(res.status).toBe(303)
    expect(res.headers.get("Location")).toBe("/x")
    expect(res.headers.get("Set-Cookie")).toBe("a=b")
    expect(redirect("/y").headers.get("Location")).toBe("/y")
  })

  it("adds the message as a query parameter, encoded", () => {
    expect(back("/admin", "msg", "Done & dusted").headers.get("Location")).toBe("/admin?msg=Done%20%26%20dusted")
    expect(back("/admin?tab=1", "err", "No").headers.get("Location")).toBe("/admin?tab=1&err=No")
    expect(back("/a", "msg", "x").status).toBe(303)
  })
})

describe("stateText and stateLabel", () => {
  it("names a reversal's reason, with its underscore as a space", () => {
    expect(stateText("reversed", "self_referral")).toBe("reversed (self referral)")
    expect(stateText("reversed", "refund")).toBe("reversed (refund)")
    expect(stateText("reversed", null)).toBe("reversed")
    expect(stateText("payable", "refund")).toBe("payable")
  })

  it("gives the hold's end day for a held row", () => {
    expect(stateLabel({ state: "held", payable_at: "2026-01-03T23:30:00.000Z", reversed_reason: null })).toBe(
      "held until 3 Jan",
    )
    expect(stateLabel({ state: "held", payable_at: "2026-12-31T00:00:00.000Z", reversed_reason: null })).toBe(
      "held until 31 Dec",
    )
    expect(stateLabel({ state: "reversed", payable_at: "2026-01-03T00:00:00.000Z", reversed_reason: "dispute" })).toBe(
      "reversed (dispute)",
    )
    expect(stateLabel({ state: "paid", payable_at: "2026-01-03T00:00:00.000Z", reversed_reason: null })).toBe("paid")
  })
})

describe("banner", () => {
  const url = new URL("https://p.example/admin?msg=Saved%20%3Cok%3E&err=Bad%20%26")
  const req = (site?: string) => new Request(url, site ? { headers: { "Sec-Fetch-Site": site } } : {})

  it("shows escaped msg and err for same-origin requests", () => {
    expect(banner(req("same-origin"), url)).toBe(
      `<p class="msg">Saved &#60;ok&#62;</p><p class="msg err">Bad &#38;</p>`,
    )
  })

  it("shows only what is present", () => {
    const u = new URL("https://p.example/admin?msg=Hi")
    expect(banner(req("same-origin"), u)).toBe(`<p class="msg">Hi</p>`)
    const e = new URL("https://p.example/admin?err=Oh")
    expect(banner(req("same-origin"), e)).toBe(`<p class="msg err">Oh</p>`)
    expect(banner(req("same-origin"), new URL("https://p.example/admin"))).toBe("")
  })

  it("shows nothing for cross-site or unlabelled requests", () => {
    expect(banner(req("cross-site"), url)).toBe("")
    expect(banner(req("same-site"), url)).toBe("")
    expect(banner(req(), url)).toBe("")
  })
})
