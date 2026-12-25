import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { configure, program, type ProductConfig } from "../src/config"
import { productSummaries } from "../src/partner-data"
import { commonTerms, termsText } from "../src/terms"
import { insertCommission } from "./helpers/fixtures"
import { harness, type Harness } from "./helpers/portal-harness"

/** The suite's program (program.config.ts), restored after each test in case it was reconfigured. */
const EXAMPLE = program()
const WIDGET: ProductConfig = {
  name: "Widget",
  url: "https://widget.example/",
  blurb: "A widget for your desk:",
  sale: "one_time",
  terms: { rateBps: 1000, months: null, holdDays: 14 },
}

let h: Harness
let id: number
let cookie: string
beforeEach(async () => {
  h = harness()
  id = h.addPartner()
  cookie = await h.signIn()
})

afterEach(() => {
  configure(EXAMPLE)
  vi.restoreAllMocks()
})

const get = async (path: string) => {
  const res = await h.call(path, { cookie })
  expect(res.status).toBe(200)
  return res
}
const html = async (path: string) => (await get(path)).text()
const title = (s: string) => `<title>${s} · Example Works Partners</title>`

describe("your links", () => {
  it("shows a product's sample wording with the partner's link after it", async () => {
    const cadence = EXAMPLE.products.cadence!
    configure({
      ...EXAMPLE,
      products: { ...EXAMPLE.products, cadence: { ...cadence, samples: ["I plan my week in <Cadence>: ", "Try it:"] } },
    })
    const page = await html("/portal/links")
    expect(page).toMatch(
      /<label class="muted" for="sample-0-0">More wording \(1\)<\/label>\s*<div class="copy"><textarea id="sample-0-0" readonly rows="4">I plan my week in &#60;Cadence&#62;: https:\/\/\S+ref=sarah<\/textarea><button type="button" data-copy="sample-0-0">Copy<\/button>/,
    )
    expect(page).toMatch(/<textarea id="sample-0-1" readonly rows="4">Try it: https:\/\/\S+ref=sarah</)
    expect(page).not.toContain("sample-1-0")
  })

  it("lists the program's materials as links, with the note", async () => {
    expect(await html("/portal/links")).not.toContain("Logos and other materials")
    configure({
      ...EXAMPLE,
      materials: {
        note: "Use the logo as it is, on white & black.",
        files: [{ label: "Logo <SVG>", url: "https://works.example/press/logo.svg?a=1&b=2" }],
      },
    })
    const page = await html("/portal/links")
    expect(page).toContain("<h2>Logos and other materials</h2><p>Use the logo as it is, on white &#38; black.</p>")
    expect(page).toContain(
      `<ul><li><a href="https://works.example/press/logo.svg?a=1&#38;b=2" rel="noopener noreferrer" target="_blank">Logo &#60;SVG&#62;</a></li></ul>`,
    )
    expect(page.indexOf("Logos and other materials")).toBeLessThan(page.indexOf("<h2>The terms</h2>"))
  })

  it("shows a note without files, and files without a note", async () => {
    configure({ ...EXAMPLE, materials: { note: "Ask us for a logo." } })
    expect(await html("/portal/links")).toContain("<h2>Logos and other materials</h2><p>Ask us for a logo.</p>\n")
    configure({ ...EXAMPLE, materials: { files: [{ label: "Logo", url: "https://works.example/logo.svg" }] } })
    expect(await html("/portal/links")).toContain("<h2>Logos and other materials</h2><ul>")
  })

  it("shows the code and a blurb with each product's link", async () => {
    const page = await html("/portal/links")
    expect(page).toContain(title("Your links"))
    expect(page).toContain(
      "Your code is <code>SARAH</code>. Any page on either site works with <code>?ref=sarah</code>",
    )
    expect(page).toMatch(
      /<textarea id="blurb-\d" readonly rows="4">Cadence Notes keeps a team[^<]* https:\/\/cadence\.example\/\?ref=sarah<\/textarea>/,
    )
    expect(page).toMatch(
      /<textarea id="blurb-\d" readonly rows="4">Harbor is a desktop app[^<]* https:\/\/harbor\.example\/\?ref=sarah<\/textarea>/,
    )
    expect(page).toMatch(/<\/div><div class="card"><h2>/)
  })

  it("shows both links, with the partner's own rate where one is set", async () => {
    h.db.raw
      .prepare("INSERT INTO partner_rates (partner_id, product, rate_bps, set_at) VALUES (?, 'cadence', 2500, ?)")
      .run(id, new Date().toISOString())
    const html = await (await h.call("/portal/links", { cookie })).text()
    expect(html).toContain("https://cadence.example/?ref=sarah")
    expect(html).toContain("https://harbor.example/?ref=sarah")
    expect(html).toContain("25% of what the customer pays")
    expect(html).toContain("30% of what the customer pays")
    expect(html).toContain("App Store")
    expect(html).toContain('src="/portal/app.js"')
  })

  it("encodes the code in the links", async () => {
    h.db.raw.prepare("UPDATE codes SET code = 'a+b_' WHERE partner_id = ?").run(id)
    expect(await html("/portal/links")).toContain("https://harbor.example/?ref=a%2Bb_")
  })

  it("adds the code to a product URL that already has a query or fragment", async () => {
    h.db.raw.prepare("UPDATE codes SET code = 'sarah-b_1' WHERE partner_id = ?").run(id)
    configure({
      ...EXAMPLE,
      products: {
        widget: { ...WIDGET, url: "https://widget.example/pricing?plan=pro#buy" },
        plain: { ...WIDGET, url: "https://plain.example" },
      },
    })
    const html = await (await h.call("/portal/links", { cookie })).text()
    expect(html).toContain('value="https://widget.example/pricing?plan=pro&#38;ref=sarah-b_1#buy"')
    expect(html).toContain(
      "A widget for your desk: https://widget.example/pricing?plan=pro&#38;ref=sarah-b_1#buy</textarea>",
    )
    expect(html).toContain('value="https://plain.example/?ref=sarah-b_1"')
  })

  it("shows a notice instead of links when the partner has no live code", async () => {
    h.db.raw.prepare("UPDATE codes SET disabled_at = ? WHERE partner_id = ?").run(new Date().toISOString(), id)
    const page = await html("/portal/links")
    expect(page).toContain(title("Your links"))
    expect(page).toContain("Your account has no live code.")
    expect(page).not.toContain("?ref=")
  })
})

describe("terms", () => {
  it("lists each term as its own item", async () => {
    const page = await html("/portal/links")
    expect(page).toContain(
      "<li>Cadence Notes: 20% of what the customer pays, before tax, on every subscription payment in the 12 months from that customer&#39;s first commissioned payment",
    )
    expect(page).toContain("<li>Harbor: 30% of what the customer pays, before tax, once, on each license sold.")
    expect(page).toContain("<li>The hold lets refunds and chargebacks settle.")
    expect(page).toContain("<li>Buying through your own link doesn&#39;t earn a commission.</li>")
    // Five items with nothing between them.
    expect(page).toMatch(/<ul>(<li>[^<]*<\/li>){5}<\/ul>/)
    expect(page).toContain(
      "<li>Payouts are monthly, through PayPal, once your payable balance reaches the minimum ($25.00 for sales in US dollars). Smaller balances roll over.</li>",
    )
  })

  it("states the payout minimum in each currency the partner earns in", async () => {
    expect(await (await h.call("/portal/links", { cookie })).text()).toContain(
      "once your payable balance reaches the minimum ($25.00 for sales in US dollars)",
    )
    insertCommission(h.db, { id: "pi_1", partner_id: id, currency: "eur" })
    insertCommission(h.db, { id: "pi_2", partner_id: id, currency: "usd" })
    const html = await (await h.call("/portal/links", { cookie })).text()
    expect(html).toContain("in a currency reaches its minimum (€25.00, $25.00)")
  })

  it("states each product's hold period from the config", async () => {
    const { cadence, harbor } = EXAMPLE.products
    configure({ ...EXAMPLE, products: { cadence, harbor: { ...harbor, terms: { ...harbor.terms, holdDays: 30 } } } })
    const html = await (await h.call("/portal/links", { cookie })).text()
    expect(html).toContain("once, on each license sold. Each commission is held 30 days")
    expect(html).toContain("held 60 days")
  })

  it("words a product missing from the config by the partner's stored terms", () => {
    const gone = { product: "gone", rate_bps: 1500, amounts: null, payments: null, hold_days: 30 }
    expect(termsText({ ...gone, months: 12 })).toContain(
      "on every subscription payment in the 12 months from that customer's first commissioned payment. A customer who cancels and comes back does not start a new 12 months. Each commission",
    )
    expect(termsText({ ...gone, months: 1 })).toContain("in the month from that customer's first commissioned payment")
    // With no month count it reads as a one-time sale.
    expect(termsText({ ...gone, months: null })).toContain("once, on each sale. Each commission is held 30 days")
  })

  it("prices the payout minimum in the currencies the partner earns in", () => {
    expect(commonTerms(["usd"])[1]).toBe(
      "Payouts are monthly, through PayPal, once your payable balance reaches $25.00. Smaller balances roll over.",
    )
    expect(commonTerms(["usd", "eur"])[1]).toMatch(
      /once your payable balance in a currency reaches its minimum \(\$25\.00, .+\)\. Smaller/,
    )
  })
})

describe("a different product list", () => {
  it("words the links and terms for a single product", async () => {
    configure({ ...EXAMPLE, cookieDays: 30, products: { widget: WIDGET } })
    const html = await (await h.call("/portal/links", { cookie })).text()
    expect(html).toContain("Any page on the site works with")
    expect(html).toContain("credited to you for 30 days")
    expect(html).toContain('value="https://widget.example/?ref=sarah"')
    expect(html).toContain("A widget for your desk: https://widget.example/?ref=sarah")
    expect(html).toContain(
      "Widget: 10% of what the customer pays, before tax, once, on each sale. Each commission is held 14 days before it can be paid out.</li>",
    )
    // Products dropped from the config are not offered, by name or by id.
    expect(html).not.toMatch(/cadence|harbor/i)
    expect(html.match(/<li>/g)).toHaveLength(4)
    const overview = await (await h.call("/portal", { cookie })).text()
    expect(overview).toContain("<h2>Widget ")
    expect(overview).not.toMatch(/cadence|harbor/i)
  })

  it("words the links and terms for three products", async () => {
    configure({
      ...EXAMPLE,
      products: {
        ...EXAMPLE.products,
        club: {
          name: "Club",
          url: "https://club.example/",
          blurb: "",
          sale: "subscription",
          terms: { rateBps: 1500, months: null, holdDays: 30 },
          termsNote: "Gift memberships don't count.",
        },
      },
    })
    const html = await (await h.call("/portal/links", { cookie })).text()
    expect(html).toContain("Any page on any of the sites works with")
    expect(html).toContain("credited to you for 60 days")
    // With an empty blurb the textarea holds only the link.
    expect(html).toContain('rows="4">https://club.example/?ref=sarah</textarea>')
    expect(html).toContain(
      "Club: 15% of what the customer pays, before tax, on every subscription payment for as long as each subscription you refer lasts. Each commission is held 30 days before it can be paid out. Gift memberships don&#39;t count.</li>",
    )
  })

  const removeHarbor = () => configure({ ...EXAMPLE, products: { cadence: EXAMPLE.products.cadence! } })

  it("keeps a removed product's earnings on the overview, under its id", async () => {
    insertCommission(h.db, { id: "pi_1", partner_id: id, state: "payable" })
    removeHarbor()
    const overview = await html("/portal")
    expect(overview).toContain('<h2>harbor <span class="muted">· 0%</span></h2>')
    expect(overview).toContain("Payable: $30.00")
    expect(overview.indexOf("<h2>Cadence Notes ")).toBeLessThan(overview.indexOf("<h2>harbor "))
    // It is no longer offered: no link and no terms.
    expect(await html("/portal/links")).not.toMatch(/harbor/i)
  })

  it("summarizes a removed product with zeroed terms", async () => {
    insertCommission(h.db, { id: "pi_1", partner_id: id, state: "payable" })
    removeHarbor()
    expect(await productSummaries(h.env, id, "2026-01-01T00:00:00.000Z")).toMatchObject([
      { terms: { product: "cadence", rate_bps: 2000 }, rows: [{ currency: "usd", payable: 0 }] },
      {
        terms: { product: "harbor", rate_bps: 0, months: null, hold_days: 0 },
        rows: [{ product: "harbor", currency: "usd", payable: 3000 }],
      },
    ])
  })

  function unlistHarbor() {
    const { cadence, harbor } = EXAMPLE.products
    configure({ ...EXAMPLE, products: { cadence: cadence!, harbor: { ...harbor!, unlisted: true } } })
  }

  it("doesn't offer an unlisted product, even to a partner it has paid", async () => {
    insertCommission(h.db, { id: "pi_1", partner_id: id })
    unlistHarbor()
    const links = await html("/portal/links")
    expect(links).not.toContain("Harbor")
    expect(links).toContain("Any page on the site works with")
  })

  it("shows an unlisted product's earnings only to a partner who has some", async () => {
    h.addPartner({ email: "other@example.com", code: "other" })
    insertCommission(h.db, { id: "pi_1", partner_id: id })
    unlistHarbor()
    const overview = await html("/portal")
    // The rate still shows, because a sale through a link already in circulation earns it.
    expect(overview).toContain('<h2>Harbor <span class="muted">· 30%</span></h2>')
    expect(overview).toContain("<h2>Cadence Notes ")
    expect(await html("/portal/referrals")).toContain("Harbor")

    const other = await h.signIn("other@example.com")
    const theirs = await (await h.call("/portal", { cookie: other })).text()
    expect(theirs).toContain("<h2>Cadence Notes ")
    expect(theirs).not.toContain("Harbor")
  })
})
