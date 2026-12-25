/** The admin's Test page: starting a test, the checks it makes itself, and what it says of each fault. */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { TEST_PATH, readSteps } from "../src/admin/test"
import { configure, program } from "../src/config"
import { endTest, startTest, type TestEvent, type TestStep } from "../src/test-referral"
import { location, setupAdmin, textRowsAfter } from "./helpers/admin-harness"
import { allRows } from "./helpers/ledger"
import { deliver, event, SECRETS } from "./helpers/stripe"
import { cbInvoice, hvSession } from "./helpers/stripe-handler"
import { setTerms } from "./helpers/terms"

const t = setupAdmin()

/** What Stripe and the product's site answer. Anything else goes to the harness's Access certificates. */
let stripe: (path: string) => Response
let site: (url: string) => Response
beforeEach(() => {
  t.env.STRIPE_WEBHOOK_SECRET_CADENCE = SECRETS.cadence
  t.env.STRIPE_WEBHOOK_SECRET_HARBOR = SECRETS.harbor
  t.env.STRIPE_KEY_CADENCE = "rk_live_1"
  stripe = () => Response.json({ data: [] })
  site = (url) =>
    new Response("", { headers: { "Set-Cookie": `ref=${new URL(url).searchParams.get("ref")}; Path=/; HttpOnly` } })
  const certs = vi.mocked(fetch).getMockImplementation()!
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const url = String(input)
    if (url.startsWith("https://api.stripe.com/v1/")) return stripe(url.slice("https://api.stripe.com/v1/".length))
    if (/^https:\/\/(www\.)?(cadence|harbor)\.example\//.test(url)) return site(url)
    return certs(input, init)
  })
})

const act = (product: string, action: string) => t.post(`/admin/test/${product}`, { action })
const start = async (product: string) => {
  expect(location(await act(product, "start"))).toMatchObject({ path: `/admin/test/${product}`, msg: "Test started." })
  return allRows(t.db, "test_runs").at(-1)!.code as string
}
/** The steps as { name: [state, note] }. */
const steps = async (product: string) => {
  const { html } = await t.get(`/admin/test/${product}`)
  return Object.fromEntries(textRowsAfter(html, "<main>").map(([name, state, note]) => [name, [state, note]]))
}
const SETTINGS = "Settings"
const KNOWS = "Your site knows the code"
const KEEPS = "Your site keeps the code"
const REACHES = "Stripe reaches this service"
const CARRIES = "The sale carries the code"
const OURS = "The sale is this product&#39;s"
const COMMISSION = "The commission is worked out"

const buyHarbor = (code: string | null, over = {}) =>
  deliver(t.env, "harbor", event("checkout.session.completed", hvSession({ client_reference_id: code, ...over })))

describe("a test from start to end", () => {
  it("gives a link, waits, then shows the commission as a partner would see it", async () => {
    expect((await t.get("/admin/test/harbor")).html).toContain("Start a test")
    const code = await start("harbor")
    const { html } = await t.get("/admin/test/harbor")
    expect(html).toContain(`href="https://harbor.example/?ref=${code}"`)
    const before = await steps("harbor")
    expect(Object.keys(before)).toEqual([SETTINGS, KNOWS, KEEPS, REACHES, CARRIES, OURS, COMMISSION])
    expect(Object.values(before).map(([state]) => state)).toEqual([
      "Works",
      "Waiting",
      "Works",
      "Waiting",
      "Waiting",
      "Waiting",
      "Waiting",
    ])

    await buyHarbor(code)
    const after = await t.get("/admin/test/harbor")
    expect(Object.values(await steps("harbor")).every(([state]) => state === "Works")).toBe(true)
    expect(after.html).toContain("It works: a sale through a partner's link earns them a commission.")
    expect((await steps("harbor"))[COMMISSION][1]).toBe("$12.00: 30% of $40.00, before tax.")
    const partner = after.html.slice(after.html.indexOf("What the partner would see"))
    expect(partner).toContain("License")
    expect(partner).toContain("<strong>$12.00</strong>")
    expect(partner).toContain("Held until")
    expect(partner).not.toContain("whole invoice")
    expect(partner).not.toContain("/portal/")
    expect(allRows(t.db)).toEqual([])

    expect(location(await act("harbor", "end")).msg).toContain("Test ended.")
    expect((await t.get("/admin/test/harbor")).html).toContain("has ended")
    expect((await t.get("/admin/test")).html).toMatch(/Worked, \d{4}-\d\d-\d\d/)
  })

  it("doesn't call a free purchase a full pass", async () => {
    const code = await start("harbor")
    await buyHarbor(code, { amount_total: 0, payment_intent: null })
    const { html } = await t.get("/admin/test/harbor")
    expect(html).toContain("The commission wasn't tested, because nothing was paid.")
    expect(html).not.toContain("It works:")
    expect(html).not.toContain("What the partner would see")
    expect((await steps("harbor"))[COMMISSION][0]).toBe("Can&#39;t tell".replace("&#39;", "'"))
    expect((await t.get("/admin/test")).html).toContain("commission not tested")
  })
})

describe("each silent mistake says what it is", () => {
  it("a missing signing secret", async () => {
    t.env.STRIPE_WEBHOOK_SECRET_HARBOR = undefined
    await start("harbor")
    expect((await steps("harbor"))[SETTINGS]).toEqual([
      "Problem",
      "STRIPE_WEBHOOK_SECRET_HARBOR isn&#39;t set, so nothing from Stripe is accepted.",
    ])
  })

  it("a wrong signing secret, until an event gets through", async () => {
    const code = await start("harbor")
    await deliver(t.env, "harbor", event("customer.created", {}), "whsec_wrong")
    expect((await steps("harbor"))[REACHES]).toEqual(["Problem", expect.stringContaining("signing secret")])
    await buyHarbor(code)
    expect((await steps("harbor"))[REACHES][0]).toBe("Works")
  })

  it("an endpoint that isn't sent the sale", async () => {
    await start("cadence")
    await deliver(t.env, "cadence", event("checkout.session.completed", { id: "cs_1" }))
    expect((await steps("cadence"))[REACHES]).toEqual([
      "Waiting",
      expect.stringContaining("It sent checkout.session.completed, but no invoice.paid."),
    ])
  })

  it("a test-mode purchase", async () => {
    await start("harbor")
    await deliver(t.env, "harbor", { ...event("checkout.session.completed", hvSession()), livemode: false })
    expect((await steps("harbor"))[REACHES]).toEqual(["Problem", expect.stringContaining("test-mode event")])
  })

  it("a checkout that doesn't pass the code on, until a sale has it", async () => {
    const code = await start("harbor")
    await buyHarbor(null)
    expect((await steps("harbor"))[CARRIES]).toEqual([
      "Problem",
      expect.stringContaining("1 sale has arrived with no partner&#39;s code: cs_1."),
    ])
    expect((await t.get("/admin/test/harbor")).html).toContain("1 step needs fixing.")
    await buyHarbor(code, { id: "cs_2" })
    expect((await steps("harbor"))[CARRIES][0]).toBe("Works")
  })

  it("a sale the service fails on", async () => {
    const code = await start("cadence")
    const parent = { subscription_details: { metadata: { referral_code: code } } }
    stripe = () => new Response("", { status: 403 })
    await deliver(t.env, "cadence", event("invoice.paid", cbInvoice("in_1", { parent, payment_intent: null })))
    const seen = await steps("cadence")
    expect(seen[CARRIES][0]).toBe("Works")
    expect(seen[COMMISSION]).toEqual([
      "Problem",
      expect.stringContaining("Stripe returned 403 for the payments of in_1"),
    ])
  })
})

describe("the Stripe key", () => {
  it("is asked for what a subscription needs, and a refusal names the permission", async () => {
    const asked: string[] = []
    stripe = (path) => {
      asked.push(path)
      return new Response("{}", { status: path.startsWith("charges") ? 403 : 200 })
    }
    await start("cadence")
    expect(asked.sort()).toEqual(["charges?limit=1", "invoice_payments?limit=1", "invoices?limit=1"])
    expect((await steps("cadence"))[SETTINGS]).toEqual([
      "Problem",
      "Charges: The key can&#39;t read this. Give it Charges read.",
    ])
    stripe = () => new Response("{}")
    expect(location(await act("cadence", "check")).msg).toContain("Checked")
    expect((await steps("cadence"))[SETTINGS][0]).toBe("Works")
  })

  it.each([
    [undefined, "It isn&#39;t set"],
    ["rk_test_1", "test-mode key"],
  ])("is refused unread when it is %s", async (key, says) => {
    t.env.STRIPE_KEY_CADENCE = key
    stripe = () => {
      throw new Error("not asked")
    }
    await start("cadence")
    expect((await steps("cadence"))[SETTINGS]).toEqual(["Problem", expect.stringContaining(says)])
  })

  it("may be a test-mode one where test events count", async () => {
    t.env.STRIPE_KEY_CADENCE = "rk_test_1"
    t.env.ALLOW_TEST_EVENTS = "1"
    await start("cadence")
    expect((await steps("cadence"))[SETTINGS][0]).toBe("Works")
  })

  it("needs more with a shared account and promotion codes, and nothing for a plain one-time product", async () => {
    const example = program()
    const asked: string[] = []
    stripe = (path) => (asked.push(path.split("?")[0]), new Response("{}"))
    await start("harbor")
    expect(asked).toEqual([])
    const more = { stripeAccount: "main", promotionCodes: true }
    const { cadence, harbor } = example.products
    configure({ ...example, products: { cadence: { ...cadence, ...more }, harbor: { ...harbor, ...more } } })
    try {
      t.env.STRIPE_KEY_HARBOR = "rk_live_2"
      await start("harbor")
      expect(asked.splice(0).sort()).toEqual(["checkout/sessions", "promotion_codes"])
      await start("cadence")
      expect(asked.sort()).toEqual(["charges", "invoice_payments", "invoices", "promotion_codes", "subscriptions"])
    } finally {
      configure(example)
    }
  })

  it.each([
    [401, "doesn&#39;t accept the key"],
    [500, "Stripe answered 500"],
  ])("says so when Stripe answers %i", async (status, says) => {
    stripe = () => new Response("", { status })
    await start("cadence")
    expect((await steps("cadence"))[SETTINGS][1]).toContain(says)
  })

  it("says so when Stripe can't be reached", async () => {
    stripe = () => {
      throw new Error("down")
    }
    await start("cadence")
    expect((await steps("cadence"))[SETTINGS][1]).toContain("couldn&#39;t be reached")
  })
})

describe("our own visit to the link", () => {
  it("finds the cookie on a page the link redirects to, or on the redirect", async () => {
    const cookie = site
    site = (url) =>
      url.startsWith("https://harbor.")
        ? new Response(null, { status: 301, headers: { Location: url.replace("harbor.", "www.harbor.") } })
        : cookie(url)
    await start("harbor")
    expect((await steps("harbor"))[KEEPS][0]).toBe("Works")
  })

  it.each<[string, () => Response, string]>([
    [
      "sets no cookie with the code",
      () => new Response("", { headers: { "Set-Cookie": "a=b" } }),
      "no cookie held the code",
    ],
    ["fails", () => new Response("", { status: 500 }), "The page answered 500."],
    [
      "can't be opened",
      () => {
        throw new Error("down")
      },
      "couldn&#39;t be opened",
    ],
    ["redirects for ever", () => new Response(null, { status: 302, headers: { Location: "/" } }), "too many times"],
    [
      "leaves https",
      () => new Response(null, { status: 302, headers: { Location: "http://harbor.example/" } }),
      "isn&#39;t https",
    ],
  ])("can't tell when the page %s", async (_what, answer, says) => {
    site = answer
    const code = await start("harbor")
    expect((await steps("harbor"))[KEEPS]).toEqual(["Can't tell", expect.stringContaining(says)])
    await buyHarbor(code)
    expect((await steps("harbor"))[KEEPS][0]).toBe("Works")
  })
})

describe("the pages", () => {
  it("say on the first page which products nobody has tested", async () => {
    expect((await t.get("/admin")).html).toContain(`<a href="/admin/test/harbor">Harbor</a>`)
    for (const product of ["harbor", "cadence"]) {
      await start(product)
      const seen = `INSERT INTO test_events (code, step, ref, detail, seen_at)
        SELECT code, 'sale', 'x', '{"state":"free"}', '' FROM test_runs WHERE product = '${product}'`
      t.db.raw.exec(seen)
    }
    expect((await t.get("/admin")).html).not.toContain("No referral has been recorded or tested")
  })

  it("list every product offered", async () => {
    await start("harbor")
    expect(textRowsAfter((await t.get("/admin/test")).html, "<main>")).toEqual([
      ["Cadence Notes", "Not tested"],
      ["Harbor", "Test open"],
    ])
  })

  it("refuse an unknown product or action, another site's form, and a check with no test open", async () => {
    expect((await t.get("/admin/test/nope")).status).toBe(404)
    expect((await act("nope", "start")).status).toBe(404)
    expect(location(await act("harbor", "dance")).err).toBe("Not a valid action.")
    expect(location(await act("harbor", "check")).err).toContain("No test is open")
    expect((await t.post("/admin/test/harbor", { action: "start" }, "https://evil.example")).status).toBe(403)
    expect((await t.call("/admin/test/harbor", { jwt: null })).status).toBe(403)
    expect(allRows(t.db, "test_runs")).toEqual([])
  })

  it("escape what came from outside", async () => {
    await start("harbor")
    await deliver(t.env, "harbor", event("<script>", {}))
    expect((await t.get("/admin/test/harbor")).html).not.toContain("<script>")
  })
})

describe("what each step says", () => {
  /** The steps for these events, newest first, as { name: [state, note] }. */
  const read = (product: "cadence" | "harbor", ...events: [TestStep, string?, string?, string?][]) => {
    const seen: TestEvent[] = events.map(([step, ref = "", detail = "", seen_at = "2026-01-01T00:00:00.000Z"]) => ({
      step,
      ref,
      detail,
      seen_at,
    }))
    const all = readSteps(t.env, product, program().products[product], seen)
    return Object.fromEntries(all.map((s) => [s.name, [s.state, s.note]]))
  }
  const FREE = JSON.stringify({ at: 1, state: "free" })
  const OURS_TEXT = "The sale is this product's"

  it("before anything is seen", () => {
    expect(read("harbor", ["keys", "", "[]"])).toEqual({
      [SETTINGS]: ["ok", "The signing secret is set. This product needs no Stripe key."],
      [KNOWS]: ["waiting", expect.stringContaining("It hasn't asked about the code.")],
      [KEEPS]: [
        "unseen",
        expect.stringMatching(/^When we opened the link, no cookie held the code\. That can be right/),
      ],
      [REACHES]: ["waiting", expect.stringContaining("Stripe has an endpoint for /webhooks/harbor")],
      [CARRIES]: ["waiting", "No new customer's sale has arrived."],
      [OURS_TEXT]: ["waiting", ""],
      [COMMISSION]: ["waiting", ""],
    })
  })

  it("when each has worked", () => {
    const keys = [
      { what: "Invoices", problem: null },
      { what: "Invoices (their payments)", problem: null },
      { what: "Charges", problem: null },
    ]
    const link = { kept: true, problem: null }
    expect(
      read(
        "cadence",
        ["asked"],
        ["keys", "", JSON.stringify(keys)],
        ["link", "", JSON.stringify(link)],
        ["event", "sale", "invoice.paid"],
        ["sale", "in_1", FREE],
      ),
    ).toEqual({
      [SETTINGS]: [
        "ok",
        "The signing secret is set, and the Stripe key can read Invoices, Invoices (their payments), Charges.",
      ],
      [KNOWS]: ["ok", "It asked this service who the code is."],
      [KEEPS]: ["ok", "Opening the link set a cookie that holds it."],
      [REACHES]: ["ok", "It sent invoice.paid."],
      [CARRIES]: ["ok", "It is on in_1."],
      [OURS_TEXT]: ["ok", "It counts for Cadence Notes."],
      [COMMISSION]: ["unseen", expect.stringContaining("nothing was paid")],
    })
  })

  it("when only the sale shows that the site did its part", () => {
    const steps = read("harbor", ["sale", "pi_1", FREE])
    expect(steps[KNOWS]).toEqual(["ok", "It never asked here, but the sale carried the code."])
    expect(steps[KEEPS]).toEqual(["ok", "The sale carried it."])
  })

  it("when the sale is refused, or another endpoint takes it", () => {
    const refused = read("harbor", [
      "sale",
      "pi_1",
      JSON.stringify({ at: 1, state: "refused", reason: "it names no product" }),
    ])
    expect(refused[CARRIES]).toEqual(["ok", "It is on pi_1."])
    expect(refused[OURS_TEXT]).toEqual([
      "problem",
      expect.stringMatching(/^The sale would not be recorded: it names no product\..* buy again: .* resend the event/),
    ])
    expect(
      read(
        "harbor",
        ["sale", "pi_1", FREE],
        ["taken", "cadence:pi_1", "pi_1"],
        ["taken", "harbor:pi_1", "pi_1"],
        ["taken", "other:pi_2", "pi_2"],
      )[OURS_TEXT],
    ).toEqual(["problem", expect.stringContaining("The endpoint of Cadence Notes and Harbor takes this sale too")])
  })

  it("when the sale couldn't be handled", () => {
    const steps = read("harbor", [
      "sale",
      "pi_1",
      JSON.stringify({ at: 1, state: "failed", reason: "Stripe returned 500" }),
    ])
    expect(steps[CARRIES][0]).toBe("ok")
    expect(steps[OURS_TEXT]).toEqual(["waiting", ""])
    expect(steps[COMMISSION]).toEqual([
      "problem",
      "The sale couldn't be handled: Stripe returned 500. Stripe sends it again by itself, or you can resend it.",
    ])
  })

  it("when a partner's promotion code counts ahead of the link", () => {
    const seen = JSON.stringify({ at: 1, state: "promotion", promotionCode: "SAVE10" })
    const steps = read("harbor", ["sale", "pi_1", seen])
    expect(steps[CARRIES][0]).toBe("ok")
    expect(steps[COMMISSION]).toEqual(["unseen", expect.stringContaining("the promotion code SAVE10 is a partner's")])
  })

  it("when the checkout names another product, whose endpoint takes the sale", () => {
    const seen = JSON.stringify({ at: 1, state: "refused", reason: 'it is for product "cadence"' })
    const [state, note] = read("harbor", ["sale", "pi_1", seen], ["taken", "cadence:pi_1", "pi_1"])[OURS_TEXT]
    expect(state).toBe("problem")
    expect(note).toContain('it is for product "cadence"')
    expect(note).not.toContain("stripeAccount")
  })

  it("when the key wasn't checked, or not for what the product needs now", () => {
    const unchecked = ["unseen", "The signing secret is set. The Stripe key wasn't checked."]
    expect(read("cadence")[SETTINGS]).toEqual(unchecked)
    expect(read("cadence", ["keys", "", "[]"])[SETTINGS]).toEqual(unchecked)
    expect(read("harbor")[SETTINGS]).toEqual(unchecked)
  })

  it("when a sale has an earlier test's code", () => {
    expect(read("harbor", ["uncoded", "cs_1", "ended"])[CARRIES][1]).toContain(
      "cs_1 (it has the code of an earlier test",
    )
  })

  it("when the sale only reached another product", () => {
    const steps = read("harbor", ["taken", "cadence:in_1", "in_1"], ["uncoded", "cs_1", "none"])
    expect(steps[CARRIES]).toEqual(["ok", "It is on in_1, which went to another product."])
    expect(steps[OURS_TEXT]).toEqual([
      "problem",
      expect.stringContaining("The endpoint of Cadence Notes took the sale"),
    ])
    expect(steps[OURS_TEXT][1]).toContain("buy Harbor instead")
  })

  it("when the site keeps an id of its own where the code should be, and when many sales have none", () => {
    const own = read("harbor", ["uncoded", "cs_1", "other"])[CARRIES]
    expect(own[0]).toBe("problem")
    expect(own[1]).toContain('set codeIn to "metadata"')
    const many = Array.from({ length: 20 }, (_, i): [TestStep, string, string] => ["uncoded", `cs_${i}`, "none"])
    const note = read("harbor", ...many)[CARRIES][1]
    expect(note).toContain("20 or more sales have arrived")
    expect(note).not.toContain("codeIn")
  })

  it("lists every fault of a kind", () => {
    const keys = [
      { what: "Invoices", problem: "No." },
      { what: "Charges", problem: "Nor this." },
    ]
    const steps = read(
      "cadence",
      ["keys", "", JSON.stringify(keys)],
      ["uncoded", "in_1", "none"],
      ["uncoded", "in_2", "other"],
      ["event", "other", "customer.created"],
    )
    expect(steps[SETTINGS]).toEqual(["problem", "Invoices: No. Charges: Nor this."])
    expect(steps[CARRIES][1]).toContain(
      "2 sales have arrived with no partner's code: in_1, in_2 (it has something else there).",
    )
    expect(steps[CARRIES][1]).not.toContain("codeIn")
    expect(steps[REACHES][1]).toContain("It sent customer.created, but no invoice.paid.")
  })

  it("holds a bad signature against the endpoint unless a sale's event has come", () => {
    const state = (...events: [TestStep, string?, string?][]) => read("cadence", ["signature"], ...events)[REACHES][0]
    expect(state()).toBe("problem")
    expect(state(["event", "other", "customer.created"])).toBe("problem")
    expect(state(["event", "sale", "invoice.paid"])).toBe("ok")
  })
})

describe("the requests it makes", () => {
  const sent = (prefix: string) =>
    vi
      .mocked(fetch)
      .mock.calls.filter(([url]) => String(url).startsWith(prefix))
      .map(([url, init]) => ({ url: String(url), init: init! }))

  it("reads Stripe with the product's key", async () => {
    await start("cadence")
    const calls = sent("https://api.stripe.com/")
    expect(calls).toHaveLength(3)
    for (const { init } of calls) {
      expect(init.headers).toEqual({ Authorization: "Bearer rk_live_1" })
      expect(init.signal).toBeInstanceOf(AbortSignal)
    }
  })

  it("names the permission each refusal is about", async () => {
    const example = program()
    const { cadence, harbor } = example.products
    const refused = async (product: "cadence" | "harbor") => {
      await start(product)
      return (await steps(product))[SETTINGS][1]
    }
    stripe = () => new Response(null, { status: 403 })
    t.env.STRIPE_KEY_HARBOR = "rk_live_2"
    const says = (what: string) => `${what}: The key can&#39;t read this. Give it ${what.split(" (")[0]} read.`
    try {
      const shared = { stripeAccount: "main" }
      configure({
        ...example,
        products: { cadence: { ...cadence, ...shared, promotionCodes: true }, harbor: { ...harbor, ...shared } },
      })
      const all = ["Invoices", "Invoices (their payments)", "Charges", "Subscriptions", "Promotion Codes"]
      expect(await refused("cadence")).toBe(all.map(says).join(" "))
      expect(await refused("harbor")).toBe(says("Checkout Sessions"))
      configure({ ...example, products: { cadence, harbor: { ...harbor, promotionCodes: true } } })
      expect(await refused("harbor")).toBe(["Checkout Sessions", "Promotion Codes"].map(says).join(" "))
    } finally {
      configure(example)
    }
  })

  it("opens the link as a browser would, one redirect at a time", async () => {
    await start("harbor")
    const [{ init }] = sent("https://harbor.example/")
    expect(init.redirect).toBe("manual")
    expect(init.headers).toEqual({ Accept: "text/html", "User-Agent": "partnerkit test referral" })
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it("follows four redirects, and only what is one", async () => {
    const cookie = site
    let hops = 0
    site = (url) =>
      hops++ < 4 ? new Response(null, { status: 302, headers: { Location: new URL(url).search } }) : cookie(url)
    await start("harbor")
    expect(hops).toBe(5)
    expect((await steps("harbor"))[KEEPS][1]).toBe("Opening the link set a cookie that holds it.")

    for (const status of [201, 400]) {
      hops = 0
      site = () => (hops++, new Response("", { status, headers: { Location: "/next" } }))
      await start("harbor")
      expect(hops).toBe(1)
    }
  })
})

describe("starting, checking and ending", () => {
  it("takes a second press at the same moment as the first", async () => {
    const batch = vi.spyOn(t.db, "batch")
    batch.mockRejectedValueOnce(new Error("D1_ERROR: UNIQUE constraint failed: test_runs.product"))
    expect(location(await act("harbor", "start"))).toEqual({
      path: "/admin/test/harbor",
      msg: "A test is open.",
      err: null,
    })
    batch.mockRejectedValueOnce(new Error("D1 is down"))
    await expect(act("harbor", "start")).rejects.toThrow("D1 is down")
  })

  it("offers each as a button, and starting as the main one only when no test is open", async () => {
    const form = (action: string, label: string, secondary: boolean) =>
      `<form class="inline" method="post" action="/admin/test/harbor"><input type="hidden" name="action" value="${action}"><button${secondary ? ' class="secondary"' : ""}>${label}</button></form>`
    const page = async () => (await t.get("/admin/test/harbor")).html
    expect(await page()).toContain(form("start", "Start a test", false))
    expect(await page()).toContain("use a promotion code for 100% off")
    await start("harbor")
    const open = await page()
    expect(open).toContain(form("check", "Check the key and link again", true))
    expect(open).toContain(form("end", "End the test", true))
    expect(open).not.toContain('value="start"')
    expect(open).toMatch(/The test ends by itself on \d{4}-\d\d-\d\d, after 7 days\./)
    expect(open).not.toContain('class="msg')
    await act("harbor", "end")
    const ended = await page()
    expect(ended).toContain(form("start", "Start another test", false))
    expect(ended).not.toContain('value="end"')
    expect(ended).not.toContain("ends by itself")
    expect((await t.get("/admin/test")).html).toMatch(/Didn&#39;t finish, \d{4}-\d\d-\d\d/)
  })

  it("counts the steps to fix, and titles the tables", async () => {
    t.env.STRIPE_WEBHOOK_SECRET_HARBOR = "whsec_x"
    await start("harbor")
    await deliver(t.env, "harbor", event("customer.created", {}), "whsec_wrong")
    t.env.STRIPE_WEBHOOK_SECRET_HARBOR = undefined
    const { html } = await t.get("/admin/test/harbor")
    expect(html).toContain("2 steps need fixing.")
    expect(html).toContain("<h1>Test a referral to Harbor</h1>")
    for (const title of ["Step", "What we saw"]) expect(html).toMatch(new RegExp(`<th[^>]*>${title}</th>`))
    const list = (await t.get("/admin/test")).html
    for (const title of ["Product", "Last test"]) expect(list).toMatch(new RegExp(`<th[^>]*>${title}</th>`))
  })

  it("shows an invoice settled by two payments as its partner would see the first", async () => {
    const code = await start("cadence")
    stripe = () =>
      Response.json({
        data: [500, 580].map((amount_paid, i) => ({ amount_paid, payment: { payment_intent: `pi_${i}` } })),
      })
    const parent = { subscription_details: { metadata: { referral_code: code } } }
    await deliver(t.env, "cadence", event("invoice.paid", cbInvoice("in_1", { parent, payment_intent: null })))
    const { html } = await t.get("/admin/test/cadence")
    const partner = html.slice(html.indexOf("What the partner would see"))
    expect(partner).toContain("paid in 2 payments")
    const rows = textRowsAfter(partner, "What the partner would see")
    const whole = rows.find(([name]) => name === "Commission on the whole invoice")!
    expect(rows[0][1]).toBe("$10.00")
    expect(whole[1]).toBe("$2.00")
  })

  it("has a page only at a product's exact path", () => {
    expect(TEST_PATH.test("/admin/test/harbor")).toBe(true)
    for (const path of ["/admin/test/harbor/x", "/x/admin/test/harbor"]) expect(TEST_PATH.test(path)).toBe(false)
  })

  it("looks again at a key that had a fault when the page is loaded, until the test ends", async () => {
    stripe = () => new Response("", { status: 403 })
    await start("cadence")
    expect((await steps("cadence"))[SETTINGS][0]).toBe("Problem")
    stripe = () => new Response("{}")
    expect((await steps("cadence"))[SETTINGS][0]).toBe("Works")
    vi.mocked(fetch).mockClear()
    const asked = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("api.stripe.com")).length
    await steps("cadence")
    expect(asked()).toBe(0)
    stripe = () => new Response("", { status: 403 })
    await act("cadence", "check")
    await act("cadence", "end")
    const before = asked()
    expect((await steps("cadence"))[SETTINGS][0]).toBe("Problem")
    expect(asked()).toBe(before)
  })

  it("shows one test, not two, when another is started while the key is checked", async () => {
    stripe = () => new Response("", { status: 403 })
    const old = await start("cadence")
    let next = ""
    const answering = vi.mocked(fetch).getMockImplementation()!
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (String(input).includes("api.stripe.com") && !next) next = await startTest(t.env, "cadence")
      return answering(input, init)
    })
    const { html } = await t.get("/admin/test/cadence")
    expect(next).toMatch(/^test-/)
    expect(html).toContain(`?ref=${next}`)
    expect(html).not.toContain(old)
  })

  it("shows a test as ended when it was ended while the key was checked", async () => {
    stripe = () => new Response("", { status: 403 })
    await start("cadence")
    const answering = vi.mocked(fetch).getMockImplementation()!
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (String(input).includes("api.stripe.com")) await endTest(t.env, "cadence")
      return answering(input, init)
    })
    const { html } = await t.get("/admin/test/cadence")
    expect(html).toContain("has ended")
    expect(html).not.toContain('value="end"')
  })

  it("doesn't call a sale with a partner's promotion code a pass", async () => {
    const example = program()
    const { cadence, harbor } = example.products
    configure({ ...example, products: { cadence, harbor: { ...harbor, promotionCodes: true } } })
    try {
      t.env.STRIPE_KEY_HARBOR = "rk_live_2"
      const id = t.partner({ status: "active" })
      await t.post(`/admin/partners/${id}/code`, { code: "sarah" })
      const code = await start("harbor")
      expect((await t.get("/admin/test/harbor")).html).toContain("Don't use a partner's promotion code")
      await buyHarbor(code, {
        discounts: [{ promotion_code: { code: "SAVE10", metadata: { referral_code: "sarah" } } }],
      })
      const { html } = await t.get("/admin/test/harbor")
      expect(html).toContain("This doesn't show whether the link earns a commission")
      expect(html).not.toContain("It works:")
      expect(html).not.toContain("What the partner would see")
      expect((await t.get("/admin/test")).html).toContain("Test open")
    } finally {
      configure(example)
    }
  })

  it("notes the key without waiting for the site, and checks on loading what wasn't", async () => {
    const certs = vi.mocked(fetch).getMockImplementation()!
    let opened = () => {}
    const answer = new Promise<void>((done) => (opened = done))
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (String(input).startsWith("https://cadence.example/")) await answer
      return certs(input, init)
    })
    const starting = act("cadence", "start")
    const noted = () => allRows(t.db, "test_events").map((e) => e.step)
    await vi.waitFor(() => expect(noted()).toEqual(["keys"]))
    t.db.raw.exec("DELETE FROM test_events")
    expect((await steps("cadence"))[SETTINGS][0]).toBe("Works")
    expect(noted()).toEqual(["keys"])
    opened()
    await starting
  })

  it("keeps a test's code, and any code shaped like one, from becoming a partner's", async () => {
    const used = await start("harbor")
    await act("harbor", "end")
    const refused =
      "Codes like test-ab12cd34ef are kept for test referrals, so that one can't be a partner's. Choose another."
    const id = t.partner({ status: "active" })
    // One no test has yet is refused too: a later test could be given it.
    for (const code of [used, "test-abcdefghjk", "TEST-ABCDEFGHJK"]) {
      t.db.raw.exec("UPDATE partners SET status = 'active', approved_at = created_at")
      expect(location(await t.post("/admin/partners", { name: "Tom", email: "tom@x.example", code })).err).toBe(refused)
      expect(location(await t.post(`/admin/partners/${id}/code`, { code })).err).toBe(refused)
      t.db.raw.exec("UPDATE partners SET status = 'pending', approved_at = NULL")
      expect(location(await t.post(`/admin/partners/${id}/approve`, { code })).err).toBe(refused)
    }
    expect(allRows(t.db, "codes").filter((r) => String(r.code).startsWith("test-"))).toEqual([])
    expect(allRows(t.db, "partners").filter((r) => r.email === "tom@x.example")).toEqual([])
  })

  it("lets a partner have a code that only resembles a test's", async () => {
    for (const [i, code] of ["test-abc", "test-abcdefghjkm", "my-test-abcdefghjk", "test_abcdefghjk"].entries()) {
      const res = await t.post("/admin/partners", { name: "Tom", email: `tom${i}@x.example`, code })
      expect(location(res).err).toBeNull()
    }
  })

  it("names every product nobody has tested", async () => {
    const before = (await t.get("/admin")).html
    expect(before).toContain(
      `<a href="/admin/test/cadence">Cadence Notes</a>, <a href="/admin/test/harbor">Harbor</a>. A test shows`,
    )
  })
})

describe("a test of a product that pays a fixed amount", () => {
  it("shows the amount, and the commission as a partner would see it", async () => {
    setTerms("harbor", { amounts: { usd: 2500 }, months: null, holdDays: 60 })
    await buyHarbor(await start("harbor"))
    expect((await steps("harbor"))[COMMISSION]).toEqual([
      "Works",
      "$25.00: the fixed amount for a payment in USD, whatever was paid.",
    ])
    const { html } = await t.get("/admin/test/harbor")
    expect(html).toContain("It works: a sale through a partner's link earns them a commission.")
    const partner = html.slice(html.indexOf("What the partner would see"))
    expect(partner).toContain(
      '<td>Your fixed amount for a payment, when it was recorded</td><td class="num">$25.00</td>',
    )
    expect(partner).toContain("<strong>$25.00</strong>")
    expect(allRows(t.db)).toEqual([])
  })

  it("says that a sale in a currency with no amount wouldn't be recorded", async () => {
    setTerms("harbor", { amounts: { usd: 2500 }, months: null, holdDays: 60 })
    await buyHarbor(await start("harbor"), { currency: "eur" })
    const all = await steps("harbor")
    expect(all[OURS]).toEqual([
      "Problem",
      "The sale would not be recorded: it was paid in EUR, and the product&#39;s amounts in the config have none for that currency. If the checkout sent the wrong thing, correct it and buy again: a resent event still says what it did. If the config was wrong, correct that and resend the event from Stripe.",
    ])
    const { html } = await t.get("/admin/test/harbor")
    expect(html).not.toContain("It works:")
    expect(html).not.toContain("What the partner would see")
    expect(allRows(t.db)).toEqual([])
    expect(allRows(t.db, "unrecorded")).toEqual([])
  })

  it("doesn't let an invoice for a change within a period undo a pass, or count as one", async () => {
    setTerms("cadence", { amounts: { usd: 500 }, months: 12, holdDays: 60 })
    const code = await start("cadence")
    const invoice = (id: string, paidAt: number, over: object) =>
      event(
        "invoice.paid",
        cbInvoice(id, {
          status_transitions: { paid_at: paidAt },
          parent: { subscription_details: { subscription: "sub_1", metadata: { referral_code: code } } },
          ...over,
        }),
      )
    const seat = {
      billing_reason: "subscription_update",
      lines: { data: [{ amount: 60, period: { start: 1 }, proration: true }] },
    }
    await deliver(t.env, "cadence", invoice("in_seat0", 1000, seat))
    const alone = await steps("cadence")
    expect(alone[OURS][0]).toBe("Works")
    expect(alone[COMMISSION]).toEqual([
      "Can't tell",
      "Not tested: it starts no billing period: it is for a change or an extra between renewals, which these terms do not count as a payment. A real one would earn nothing either.",
    ])
    expect((await t.get("/admin/test/cadence")).html).not.toContain("It works")
    await deliver(t.env, "cadence", invoice("in_1", 2000, { billing_reason: "subscription_create" }))
    await deliver(t.env, "cadence", invoice("in_seat", 3000, seat))
    expect((await steps("cadence"))[COMMISSION][0]).toBe("Works")
    expect((await t.get("/admin/test/cadence")).html).toContain("It works")
  })

  it("shows first payment only in what the partner would see", async () => {
    setTerms("cadence", { rateBps: 2000, payments: 1, holdDays: 60 })
    const code = await start("cadence")
    const invoice = cbInvoice("in_1", {
      billing_reason: "subscription_create",
      parent: { subscription_details: { subscription: "sub_1", metadata: { referral_code: code } } },
    })
    await deliver(t.env, "cadence", event("invoice.paid", invoice))
    const { html } = await t.get("/admin/test/cadence")
    expect(html).toContain("Recorded under terms that pay on the customer's first payment only.")
  })
})
