/** The program page's content, and applications sent from it. Where the page is served is in program-page-routing.test.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { configure, program } from "../src/config"
import { reconfigure } from "./helpers/terms"
import { ACME, FORM, ORIGIN, programPageHarness, type ProgramPageHarness } from "./helpers/program-page-harness"

const EXAMPLE = program()

let h: ProgramPageHarness

beforeEach(() => {
  configure(ACME)
  h = programPageHarness()
})
afterEach(() => {
  configure(EXAMPLE)
  vi.restoreAllMocks()
})

const pageHtml = async (path = "/program") => (await h.call(path)).text()
const partnerCount = () => h.db.raw.prepare("SELECT COUNT(*) AS n FROM partners").get()

describe("the program page", () => {
  it("names the company and its listed products", async () => {
    const res = await h.call("/program")
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain("<title>Partner program · Acme &#38; Co</title>")
    expect(html).toContain("<h1>Acme &#38; Co partner program</h1>")
    expect(html).toContain(
      "<p>Recommend Widget &#60;1&#62; and Club to your audience and earn a share of every sale you send.</p>",
    )
  })

  it("doesn't promise a share of every sale when a product pays another way", async () => {
    for (const terms of [
      { amounts: { usd: 1500 }, months: 12, holdDays: 60 },
      { rateBps: 2000, payments: 1 as const, holdDays: 60 },
    ]) {
      configure(ACME)
      reconfigure((now) => {
        const [id, product] = Object.entries(now.products).find(([, p]) => p.sale === "subscription")!
        return { ...now, products: { ...now.products, [id]: { ...product, terms } } }
      })
      const html = await (await h.call("/program")).text()
      expect(html).toContain("to your audience and earn a commission on the customers you send.</p>")
      expect(html).not.toContain("a share of every sale")
    }
  })

  it("describes each product on the config's terms", async () => {
    const html = await pageHtml()
    expect(html).toContain(`<h2><a href="https://widget.example/?a=1">Widget &#60;1&#62;</a></h2>
<p>Widget &#60;1&#62;: 12.5% of what the customer pays, before tax, once, on each license sold. Each commission is held 14 days before it can be paid out.</p>`)
    expect(html).toContain(
      "Club: 20% of what the customer pays, before tax, on every subscription payment in the 6 months from that customer&#39;s first commissioned payment. A customer who cancels and comes back does not start a new 6 months. Each commission is held 30 days before it can be paid out. Gift cards don&#39;t count.",
    )
  })

  it("leaves out an unlisted product", async () => {
    expect(await pageHtml()).not.toContain("Old")
  })

  it("says how long a reader is credited to the partner", async () => {
    expect(await pageHtml()).toContain(
      "to any page on either site. A reader who arrives through your link is credited to you for 45 days.",
    )
  })

  it("says a partner's own purchase earns nothing", async () => {
    expect(await pageHtml()).toContain("<li>Buying through your own link doesn&#39;t earn a commission.</li>")
  })

  it("says 'the site' when there is one product", async () => {
    configure({ ...ACME, products: { widget: ACME.products.widget! } })
    expect(await pageHtml()).toContain("to any page on the site.")
  })

  describe("with three products", () => {
    beforeEach(() => {
      const { widget, club } = ACME.products
      configure({ ...ACME, products: { widget: widget!, club: club!, third: club! } })
    })

    it("says 'any of the sites'", async () => {
      expect(await pageHtml()).toContain("to any page on any of the sites.")
    })

    it("lists all three names", async () => {
      expect(await pageHtml()).toContain("Recommend Widget &#60;1&#62;, Club and Club to")
    })
  })

  it("has the application form, posting to /apply", async () => {
    const html = await pageHtml()
    expect(html).toContain('<h2 id="apply">Apply</h2>')
    expect(html).toContain('<form class="stack" method="post" action="/apply">')
    for (const field of [
      'name="name" required',
      'name="email" type="email" required',
      'name="paypal_email"',
      'name="code"',
      'name="about"',
      'name="company_url" tabindex="-1"',
    ]) {
      expect(html, field).toContain(field)
    }
    expect(html).toContain("Codes are 4–64 letters, digits, - or _.")
  })

  // Not rendered at all, so a browser's autofill can't fill it and get a real application dropped.
  it("doesn't render the honeypot field", async () => {
    const html = await pageHtml()
    expect(html).toContain('<label class="hp" hidden aria-hidden="true">Leave this empty <input name="company_url"')
    expect(html).toContain(".hp { display:none; }")
  })

  it("shows how to read the feed", async () => {
    const html = await pageHtml()
    expect(html).toContain('<h2 id="feed">')
    expect(html).toContain(`curl -H "Authorization: Bearer $TOKEN" ${ORIGIN}/feed/v1/summary`)
  })

  it("links to the partner sign-in", async () => {
    expect(await pageHtml()).toContain('<a href="/portal">Partner sign-in</a>')
  })

  it("may be indexed", async () => {
    expect(await pageHtml()).not.toContain("noindex")
  })

  it("is HTML whose policy lets the form post to the service", async () => {
    const res = await h.call("/program")
    expect(res.headers.get("Content-Security-Policy")).toContain("form-action 'self'")
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8")
  })

  it("has the company's name at the top, beside its links", async () => {
    expect(await pageHtml()).toContain("<header><nav><strong>Acme &#38; Co Partners</strong><a ")
  })

  it("needs no database", async () => {
    h.env = {}
    expect((await h.call("/program")).status).toBe(200)
  })
})

describe("Turnstile on the program page", () => {
  const HOST = "https://challenges.cloudflare.com"

  it("is absent, and its host isn't allowed, without a site key", async () => {
    const res = await h.call("/program")
    expect(res.headers.get("Content-Security-Policy")).not.toContain("script-src")
    const html = await res.text()
    expect(html).not.toContain("cf-turnstile")
    expect(html).not.toContain("<script")
  })

  it("puts the widget in the form, and allows its host only", async () => {
    h.env.TURNSTILE_SITEKEY = '0x4"key'
    const res = await h.call("/program")
    expect(res.headers.get("Content-Security-Policy")).toBe(
      `default-src 'none'; style-src 'unsafe-inline'; script-src ${HOST}; frame-src ${HOST}; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
    )
    const form = (await res.text()).split('<form class="stack"')[1]!.split("</form>")[0]!
    expect(form).toContain(
      '<div class="cf-turnstile" data-sitekey="0x4&#34;key" data-action="partner-application" data-theme="dark"></div>',
    )
    expect(form).toContain(`<script src="${HOST}/turnstile/v0/api.js" async defer></script>`)
    expect(form).toContain("<noscript>")
  })

  it("matches a light look", async () => {
    configure({ ...ACME, look: { scheme: "light" } })
    h.env.TURNSTILE_SITEKEY = "0x4"
    expect(await pageHtml()).toContain('data-theme="light"')
  })

  it("logs a secret without a site key, which would refuse everyone", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    h.env.TURNSTILE_SECRET = "secret"
    expect(await pageHtml()).not.toContain("cf-turnstile")
    expect(error).toHaveBeenCalledWith(expect.stringContaining("without TURNSTILE_SITEKEY"))
  })

  it("isn't on the thank-you page", async () => {
    h.env.TURNSTILE_SITEKEY = "0x4"
    expect((await h.call("/program/thanks")).headers.get("Content-Security-Policy")).not.toContain("script-src")
  })
})

describe("the thank-you page", () => {
  it("thanks the applicant and links back to the program", async () => {
    const thanks = await h.call("/program/thanks")
    expect(thanks.status).toBe(200)
    const html = await thanks.text()
    expect(html).toContain("<title>Application received · Acme &#38; Co</title>")
    expect(html).toContain("<h1>Thanks, we've got it.</h1>")
    expect(html).toContain('<a href="/program">Back to the program</a>')
  })

  it("isn't indexed", async () => {
    expect(await pageHtml("/program/thanks")).toContain('<meta name="robots" content="noindex">')
  })

  it("has the company's name at the top, with no links beside it", async () => {
    expect(await pageHtml("/program/thanks")).toContain(
      "<header><nav><strong>Acme &#38; Co Partners</strong></nav></header>",
    )
  })
})

describe("the program and thank-you pages", () => {
  it("answer only GET and HEAD", async () => {
    for (const path of ["/program", "/program/thanks"]) {
      const res = await h.call(path, { method: "POST" })
      expect(res.status).toBe(405)
      expect(res.headers.get("Allow")).toBe("GET, HEAD")
      expect(await res.json()).toEqual({ error: "Method not allowed." })
      expect((await h.call(path, { method: "HEAD" })).status).toBe(200)
    }
  })

  it("are 404 at any similar path", async () => {
    for (const path of ["/program//", "/program/thanks/x", "/programs", "/program.json", "/partners", "/Program"])
      expect((await h.call(path)).status, path).toBe(404)
  })

  it("are served with one trailing slash too", async () => {
    expect(await pageHtml("/program/")).toContain('<h2 id="apply">Apply</h2>')
    expect(await pageHtml("/program/thanks/")).toContain("Thanks, we've got it.")
  })
})

describe("applying from the program page", () => {
  it("redirects the applicant to the thank-you page", async () => {
    const res = await h.apply(FORM)
    expect(res.status).toBe(303)
    expect(res.headers.get("Location")).toBe(`${ORIGIN}/program/thanks`)
    expect((await h.call(new URL(res.headers.get("Location")!).pathname)).status).toBe(200)
  })

  it("saves the application as a pending partner", async () => {
    await h.apply(FORM)
    expect(h.db.raw.prepare("SELECT name, email, status, requested_code FROM partners").all()).toEqual([
      { name: "Sam Smith", email: "sam@example.com", status: "pending", requested_code: "sampod" },
    ])
  })

  it("emails the admin", async () => {
    await h.apply(FORM)
    expect(h.email.sent[0]).toMatchObject({ to: "admin@acme.example", subject: "Partner application: Sam Smith" })
  })

  it("links a refused application back to the page's form", async () => {
    const res = await h.apply({ ...FORM, email: "not an email" })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain(`<a href="${ORIGIN}/program#apply">Back to the form</a>`)
  })

  it("refuses a form posted from another origin", async () => {
    expect((await h.apply(FORM, "https://evil.example")).status).toBe(403)
    expect((await h.apply(FORM, `${ORIGIN}.evil.example`)).status).toBe(403)
    expect(partnerCount()).toEqual({ n: 0 })
  })

  it("refuses a form that names no origin", async () => {
    expect((await h.apply(FORM, null)).status).toBe(403)
    expect(partnerCount()).toEqual({ n: 0 })
  })
})

describe("a company with a site of its own", () => {
  const SITE = "https://acme.example"
  beforeEach(() => void configure({ ...ACME, site: SITE, programPath: "/partners" }))

  it("redirects an application to the site's thank-you page", async () => {
    const res = await h.apply(FORM, SITE)
    expect(res.headers.get("Location")).toBe(`${SITE}/partners/thanks`)
  })

  it("links a refused application back to the site's form", async () => {
    const bad = await h.apply({ ...FORM, email: "x" }, SITE)
    expect(await bad.text()).toContain(`<a href="${SITE}/partners#apply">Back to the form</a>`)
  })

  it("accepts the site's form from www", async () => {
    expect((await h.apply(FORM, "https://www.acme.example")).headers.get("Location")).toBe(`${SITE}/partners/thanks`)
  })

  it("serves no program page from the service", async () => {
    for (const path of ["/program", "/program/thanks", "/partners", "/partners/thanks"])
      expect((await h.call(path)).status, path).toBe(404)
  })

  it("refuses a form posted from the service's own origin", async () => {
    expect((await h.apply({ ...FORM, email: "b@example.com" })).status).toBe(403)
    expect(partnerCount()).toEqual({ n: 0 })
  })
})

describe("the payout minimum on the program page", () => {
  it("is given for US dollar sales, not as one amount for every currency", async () => {
    const page = await pageHtml()
    expect(page).toContain(
      "once your payable balance reaches the minimum ($25.00 for sales in US dollars). Smaller balances roll over.",
    )
    expect(page).not.toContain("reaches $25.00.")
  })
})
