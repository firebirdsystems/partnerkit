import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { configure, program } from "../src/config"
import { base64url } from "../src/tokens"
import { feedHarness, type FeedHarness } from "./helpers/feed-harness"
import { insertCommission } from "./helpers/fixtures"
import { loadSchema, problems } from "./helpers/schema"
import { reconfigure, setTerms } from "./helpers/terms"

let h: FeedHarness

beforeEach(async () => {
  h = await feedHarness()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe("summary, for a product no longer in the program", () => {
  const example = program()
  afterEach(() => void configure(example))

  beforeEach(() => {
    insertCommission(h.db, { id: "pi_1", partner_id: 1, state: "payable" })
    configure({
      ...example,
      products: {
        club: {
          name: "Club",
          url: "https://club.example/",
          blurb: "",
          sale: "subscription",
          terms: { rateBps: 1500, months: null, holdDays: 30 },
        },
      },
    })
  })

  it("still lists what the product earned, under its id", async () => {
    const r = await h.get("/feed/v1/summary")
    expect(r.body.products).toMatchObject([
      { product: "club", name: "Club", terms: { rate_bps: 1500, months: null, hold_days: 30 }, payable: 0 },
      { product: "harbor", name: "harbor", terms: { rate_bps: 0, months: null, hold_days: 0 }, payable: 3000 },
    ])
  })

  it("keeps each removed product's totals separate", async () => {
    insertCommission(h.db, { id: "pi_2", partner_id: 1, state: "held", product: "cadence" })
    const two = await h.get("/feed/v1/summary")
    expect(two.body.products.map((p: any) => [p.product, p.held, p.payable])).toEqual([
      ["club", 0, 0],
      ["cadence", 3000, 0],
      ["harbor", 0, 3000],
    ])
  })

  // v1's fields are fixed. A new one, such as the sale type, waits for /feed/v2/.
  it("adds no field to v1", async () => {
    const r = await h.get("/feed/v1/summary")
    for (const p of r.body.products) expect(p).not.toHaveProperty("sale")
  })
})

describe("summary", () => {
  it("lists each product's terms, with zero totals in usd before any sale", async () => {
    h.db.raw.exec(
      "INSERT INTO partner_rates (partner_id, product, rate_bps, set_at) VALUES (1, 'cadence', 2500, '2026-01-01')",
    )
    const r = await h.get("/feed/v1/summary")
    expect(r.status).toBe(200)
    expect(r.headers.get("Cache-Control")).toBe("no-store")
    const zero = { referrals: 0, paid_sales: 0, earned: 0, paid_out: 0 }
    expect(r.body.products).toEqual([
      {
        product: "cadence",
        name: "Cadence Notes",
        terms: { rate_bps: 2500, months: 12, hold_days: 60 },
        currency: "usd",
        lifetime: zero,
        month: zero,
        held: 0,
        payable: 0,
      },
      {
        product: "harbor",
        name: "Harbor",
        terms: { rate_bps: 3000, months: null, hold_days: 60 },
        currency: "usd",
        lifetime: zero,
        month: zero,
        held: 0,
        payable: 0,
      },
    ])
  })

  it("gives month_start as the first of the current UTC month", async () => {
    const r = await h.get("/feed/v1/summary")
    const d = new Date()
    expect(r.body.month_start).toBe(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString())
  })

  it("gives generated_at as the current time", async () => {
    const r = await h.get("/feed/v1/summary")
    expect(Math.abs(Date.parse(r.body.generated_at) - Date.now())).toBeLessThan(5000)
  })

  it("shows the partner's own sales only", async () => {
    insertCommission(h.db, { id: "pi_1", amount_cents: 3000, state: "payable" })
    insertCommission(h.db, { id: "pi_2", partner_id: 2, amount_cents: 9999, state: "payable" })
    const hv = (await h.get("/feed/v1/summary")).body.products.find((p: any) => p.product === "harbor")
    expect(hv.payable).toBe(3000)
    expect(hv.lifetime.earned).toBe(3000)
  })
})

describe("commissions", () => {
  const paid = (i: number) => new Date(Date.UTC(2026, 0, i)).toISOString()

  beforeEach(() => {
    for (let i = 1; i <= 5; i++) insertCommission(h.db, { id: `pi_${i}`, paid_at: paid(i), updated_at: paid(10 + i) })
    insertCommission(h.db, { id: "pi_other", partner_id: 2, paid_at: paid(9) })
  })

  it("lists the partner's rows newest first", async () => {
    const r = await h.get("/feed/v1/commissions")
    expect(r.status).toBe(200)
    expect(r.headers.get("Cache-Control")).toBe("no-store")
    expect(r.body.data.map((c: any) => c.paid_at)).toEqual([5, 4, 3, 2, 1].map(paid))
    expect(r.body.next_cursor).toBeNull()
  })

  it("gives rows ids of its own, never Stripe's", async () => {
    const r = await h.get("/feed/v1/commissions")
    expect(r.body.data[0].id).toMatch(/^c_[0-9a-f]{16}$/)
    expect(JSON.stringify(r.body)).not.toContain("pi_")
  })

  it("puts next_since five minutes before generated_at", async () => {
    const r = await h.get("/feed/v1/commissions")
    expect(Date.parse(r.body.generated_at) - Date.parse(r.body.next_since)).toBe(5 * 60 * 1000)
  })

  it("gives generated_at as the current time", async () => {
    const r = await h.get("/feed/v1/commissions")
    expect(Math.abs(Date.parse(r.body.generated_at) - Date.now())).toBeLessThan(5000)
  })

  it("pages with a cursor until the last page", async () => {
    const first = await h.get("/feed/v1/commissions?limit=2")
    expect(first.body.data.map((c: any) => c.paid_at)).toEqual([paid(5), paid(4)])
    expect(first.body.next_cursor).toBeTypeOf("string")
    const second = await h.get(`/feed/v1/commissions?limit=2&cursor=${first.body.next_cursor}`)
    expect(second.body.data.map((c: any) => c.paid_at)).toEqual([paid(3), paid(2)])
    const third = await h.get(`/feed/v1/commissions?limit=2&cursor=${second.body.next_cursor}`)
    expect(third.body.data.map((c: any) => c.paid_at)).toEqual([paid(1)])
    expect(third.body.next_cursor).toBeNull()
  })

  it("has no cursor when the last page is exactly full", async () => {
    const exact = await h.get("/feed/v1/commissions?limit=5")
    expect(exact.body.data).toHaveLength(5)
    expect(exact.body.next_cursor).toBeNull()
  })

  it("filters by since, inclusive", async () => {
    const r = await h.get(`/feed/v1/commissions?since=${encodeURIComponent(paid(14))}`)
    expect(r.body.data.map((c: any) => c.paid_at)).toEqual([paid(5), paid(4)])
  })

  it("accepts a date without a time as since", async () => {
    const d = await h.get(`/feed/v1/commissions?since=2026-01-14`)
    expect(d.body.data.map((c: any) => c.paid_at)).toEqual([paid(5), paid(4)])
  })

  it("accepts limits from 1 to 500", async () => {
    expect((await h.get("/feed/v1/commissions?limit=1")).body.data).toHaveLength(1)
    expect((await h.get("/feed/v1/commissions?limit=500")).status).toBe(200)
  })

  it("refuses a limit that isn't a whole number from 1 to 500", async () => {
    for (const bad of ["0", "-1", "501", "1.5", "abc", ""]) {
      const r = await h.get(`/feed/v1/commissions?limit=${bad}`)
      expect(r.status, bad).toBe(400)
      expect(r.body).toEqual({ error: "limit is a whole number from 1 to 500." })
      expect(r.headers.get("Cache-Control")).toBe("no-store")
    }
  })

  it("refuses a since that isn't a time", async () => {
    const r = await h.get("/feed/v1/commissions?since=yesterday")
    expect(r.status).toBe(400)
    expect(r.body).toEqual({ error: "since is an ISO 8601 time." })
  })

  it("refuses a cursor it didn't give out", async () => {
    const bad = [
      "!!!",
      base64url("not json"),
      base64url("5"),
      base64url('["2026-01-01T00:00:00.000Z", 5]'),
      base64url('[5, "c_0000000000000000"]'),
      base64url("[]"),
    ]
    for (const cursor of bad) {
      const r = await h.get(`/feed/v1/commissions?cursor=${encodeURIComponent(cursor)}`)
      expect(r.status, cursor).toBe(400)
      expect(r.body).toEqual({ error: "cursor isn't one this feed gave out." })
    }
  })
})

describe("campaigns", () => {
  const example = program()
  afterEach(() => void configure(example))
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-20T12:00:00.000Z") })
    h.db.raw.exec(`INSERT INTO codes (code, partner_id, created_at, campaign, disabled_at) VALUES
      ('sarah', 1, 'a', NULL, NULL), ('sarah-spring', 1, 'a', 'Spring', NULL), ('sarah-old', 1, 'a', 'Autumn', 'b'),
      ('dan-spring', 2, 'a', 'Spring', NULL)`)
  })
  const paid = (id: string, code: string, at: string, over: Record<string, string | number | null> = {}) =>
    insertCommission(h.db, { id, partner_id: 1, code, customer_ref: id, paid_at: at, ...over })

  it("is empty before any sale or click", async () => {
    const r = await h.get("/feed/v1/campaigns")
    expect(r.status).toBe(200)
    expect(r.headers.get("Cache-Control")).toBe("no-store")
    expect(r.body).toEqual({
      generated_at: "2026-03-20T12:00:00.000Z",
      month_start: "2026-03-01T00:00:00.000Z",
      campaigns: [],
    })
  })

  it("gives each campaign's lifetime and this month, with the plain link as the row with no campaign", async () => {
    paid("pi_1", "sarah", "2026-02-10T00:00:00.000Z")
    paid("pi_2", "sarah-spring", "2026-02-11T00:00:00.000Z")
    paid("pi_3", "sarah-spring", "2026-03-02T00:00:00.000Z", { amount_cents: 1000, earned_cents: 1000 })
    paid("pi_4", "sarah-old", "2026-03-03T00:00:00.000Z", { product: "cadence", currency: "eur" })
    const r = await h.get("/feed/v1/campaigns")
    expect(r.body.campaigns).toEqual([
      {
        campaign: null,
        code: null,
        archived: false,
        product: "harbor",
        name: "Harbor",
        clicks: null,
        totals: [
          {
            currency: "usd",
            lifetime: { referrals: 1, paid_sales: 1, earned: 3000 },
            month: { referrals: 0, paid_sales: 0, earned: 0 },
          },
        ],
      },
      {
        campaign: "Autumn",
        code: "sarah-old",
        archived: true,
        product: "cadence",
        name: "Cadence Notes",
        clicks: null,
        totals: [
          {
            currency: "eur",
            lifetime: { referrals: 1, paid_sales: 1, earned: 3000 },
            month: { referrals: 1, paid_sales: 1, earned: 3000 },
          },
        ],
      },
      {
        campaign: "Spring",
        code: "sarah-spring",
        archived: false,
        product: "harbor",
        name: "Harbor",
        clicks: null,
        totals: [
          {
            currency: "usd",
            lifetime: { referrals: 2, paid_sales: 2, earned: 4000 },
            month: { referrals: 1, paid_sales: 1, earned: 1000 },
          },
        ],
      },
    ])
  })

  it("gives clicks for a product that counts them, for all time and this month", async () => {
    configure({
      ...example,
      products: { ...example.products, harbor: { ...example.products.harbor!, countClicks: true } },
    })
    h.db.raw.exec(`INSERT INTO clicks (day, code, product, n) VALUES
      ('2026-02-28', 'sarah-spring', 'harbor', 5), ('2026-03-01', 'sarah-spring', 'harbor', 2), ('2026-02-01', 'sarah', 'harbor', 9)`)
    paid("pi_1", "sarah-spring", "2026-02-11T00:00:00.000Z")
    const r = await h.get("/feed/v1/campaigns")
    expect(r.body.campaigns.map((c: any) => [c.code, c.totals.length, c.clicks])).toEqual([
      [null, 0, { lifetime: 9, month: 0 }],
      ["sarah-spring", 1, { lifetime: 7, month: 2 }],
    ])
  })

  it("gives a product's clicks once, beside its sales in each currency", async () => {
    configure({
      ...example,
      products: { ...example.products, harbor: { ...example.products.harbor!, countClicks: true } },
    })
    h.db.raw.exec(`INSERT INTO clicks (day, code, product, n) VALUES ('2026-03-05', 'sarah-spring', 'harbor', 4)`)
    paid("pi_1", "sarah-spring", "2026-02-11T00:00:00.000Z", { currency: "eur" })
    paid("pi_2", "sarah-spring", "2026-03-11T00:00:00.000Z")
    const r = await h.get("/feed/v1/campaigns")
    expect(r.body.campaigns.map((c: any) => [c.code, c.clicks])).toEqual([["sarah-spring", { lifetime: 4, month: 4 }]])
    expect(r.body.campaigns[0].totals.map((t: any) => [t.currency, t.lifetime.paid_sales, t.month.paid_sales])).toEqual(
      [
        ["eur", 1, 0],
        ["usd", 1, 1],
      ],
    )
  })

  it("keeps a campaign's months for two products apart", async () => {
    paid("in_1", "sarah-spring", "2026-02-11T00:00:00.000Z", { product: "cadence" })
    paid("pi_1", "sarah-spring", "2026-03-11T00:00:00.000Z")
    paid("pi_2", "sarah-spring", "2026-03-12T00:00:00.000Z")
    paid("in_2", "sarah-spring", "2026-03-11T00:00:00.000Z", { product: "cadence" })
    const r = await h.get("/feed/v1/campaigns")
    expect(r.body.campaigns.map((c: any) => [c.product, c.totals[0].month.paid_sales])).toEqual([
      ["cadence", 1],
      ["harbor", 2],
    ])
  })

  it("gives no clicks for a product that has stopped counting them, not a month of 0", async () => {
    h.db.raw.exec("INSERT INTO clicks (day, code, product, n) VALUES ('2026-01-01', 'sarah-spring', 'harbor', 100)")
    paid("pi_1", "sarah-spring", "2026-02-11T00:00:00.000Z")
    expect((await h.get("/feed/v1/campaigns")).body.campaigns.map((c: any) => c.clicks)).toEqual([null])
  })

  it("shows the partner's own campaigns only", async () => {
    insertCommission(h.db, { id: "pi_9", partner_id: 2, code: "dan-spring" })
    expect((await h.get("/feed/v1/campaigns")).body.campaigns).toEqual([])
  })

  it("names no customer and no Stripe id", async () => {
    paid("pi_secret", "sarah-spring", "2026-03-02T00:00:00.000Z", { customer_ref: "cus_secret" })
    const text = JSON.stringify((await h.get("/feed/v1/campaigns")).body)
    expect(text).not.toContain("secret")
  })
})

describe("the feed against its schema", () => {
  const schema = loadSchema("feed-v1")
  const fits = (def: string, value: unknown) =>
    problems((schema.$defs as Record<string, Record<string, unknown>>)[def]!, value)

  it("matches every v1 response field for field", async () => {
    const example = program()
    onTestFinished(() => void configure(example))
    configure({
      ...example,
      products: { ...example.products, harbor: { ...example.products.harbor!, countClicks: true } },
    })
    insertCommission(h.db, { id: "pi_1", partner_id: 1, state: "payable" })
    insertCommission(h.db, { id: "pi_2", partner_id: 1, state: "reversed", reversed_reason: "refund" })
    const summary = await h.get("/feed/v1/summary")
    expect(summary.body.products.length).toBeGreaterThan(0)
    expect(fits("summary", summary.body)).toEqual([])
    const page = await h.get("/feed/v1/commissions?limit=1")
    expect(page.body.data).toHaveLength(1)
    expect(page.body.next_cursor).not.toBeNull()
    expect(fits("commissions", page.body)).toEqual([])
    expect(fits("commissions", (await h.get(`/feed/v1/commissions?cursor=${page.body.next_cursor}`)).body)).toEqual([])
    expect(fits("error", (await h.get("/feed/v1/commissions?limit=0")).body)).toEqual([])
    expect(fits("error", (await h.get("/feed/v1/summary", { token: null })).body)).toEqual([])
    h.db.raw.exec(
      `INSERT INTO codes (code, partner_id, created_at, campaign) VALUES ('sarah-spring', 1, 'a', 'Spring')`,
    )
    h.db.raw.exec(`INSERT INTO clicks (day, code, product, n) VALUES ('2026-01-01', 'sarah-spring', 'harbor', 3)`)
    insertCommission(h.db, { id: "pi_3", partner_id: 1, code: "sarah-spring" })
    const campaigns = await h.get("/feed/v1/campaigns")
    expect(campaigns.body.campaigns.map((c: any) => c.totals.length)).toEqual([1, 1])
    expect(fits("campaigns", campaigns.body)).toEqual([])
    // A commission's row is as v1 fixed it: the campaign isn't added to it.
    const rows = await h.get("/feed/v1/commissions")
    expect(fits("commissions", rows.body)).toEqual([])
    for (const row of rows.body.data) expect(row).not.toHaveProperty("campaign")
    expect(fits("error", (await h.get("/feed/v1/nope")).body)).toEqual([])
    expect(fits("token_revoked", (await h.get("/feed/v1/token", { method: "DELETE" })).body)).toEqual([])
  })

  describe("the schema check itself", () => {
    const row = {
      product: "p",
      name: "P",
      terms: { rate_bps: 1, months: null, hold_days: 0 },
      currency: "usd",
      lifetime: { referrals: 0, paid_sales: 0, earned: 0, paid_out: 0 },
      month: { referrals: 0, paid_sales: 0, earned: 0, paid_out: 0 },
      held: 0,
      payable: 0,
    }
    const body = { generated_at: "2026-01-01T00:00:00.000Z", month_start: "2026-01-01T00:00:00.000Z", products: [row] }

    it("passes a summary that fits", () => {
      expect(fits("summary", body)).toEqual([])
    })

    it("reports a field added to v1", () => {
      expect(fits("summary", { ...body, products: [{ ...row, sale: "one_time" }] })).toEqual([
        "$.products[0]: has sale, which the schema doesn't",
      ])
    })

    it("reports a field of the wrong type", () => {
      expect(fits("summary", { ...body, products: [{ ...row, held: "0" }] })).toEqual([
        "$.products[0].held: is string, not integer",
      ])
    })

    it("reports a missing field", () => {
      const { payable: _, ...short } = row
      expect(fits("summary", { ...body, products: [short] })).toEqual(["$.products[0]: lacks payable"])
    })
  })
})

describe("terms", () => {
  const FIXED = { amounts: { usd: 1500, eur: 1400 }, payments: 1 as const, holdDays: 60 }
  const schema = (loadSchema("feed-v1").$defs as Record<string, Record<string, unknown>>).terms!

  it("gives each product on offer with the partner's terms, as the description would", async () => {
    const r = await h.get("/feed/v1/terms")
    expect(r.status).toBe(200)
    expect(r.headers.get("Cache-Control")).toBe("no-store")
    expect(r.body).toEqual({
      generated_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      products: [
        {
          product: "cadence",
          name: "Cadence Notes",
          sale: "subscription",
          terms: { rate_bps: 2000, months: 12, hold_days: 60 },
        },
        { product: "harbor", name: "Harbor", sale: "one_time", terms: { rate_bps: 3000, months: null, hold_days: 60 } },
      ],
    })
    expect(problems(schema, r.body)).toEqual([])
  })

  it("gives fixed amounts and first payment only in full, with the partner's own amount", async () => {
    setTerms("cadence", FIXED)
    h.db.raw
      .exec(`INSERT INTO partner_amounts VALUES (1, 'cadence', 'eur', 2000, 'x'), (2, 'cadence', 'usd', 9900, 'x');
      INSERT INTO partner_rates VALUES (1, 'harbor', 4000, 'x'), (1, 'cadence', 5000, 'x')`)
    const r = await h.get("/feed/v1/terms")
    expect(r.body.products.map((p: any) => p.terms)).toEqual([
      { amounts: { usd: 1500, eur: 2000 }, payments: 1, hold_days: 60 },
      { rate_bps: 4000, months: null, hold_days: 60 },
    ])
    expect(problems(schema, r.body)).toEqual([])
  })

  it("leaves out an unlisted product", async () => {
    reconfigure((now) => ({
      ...now,
      products: { ...now.products, harbor: { ...now.products.harbor!, unlisted: true } },
    }))
    expect((await h.get("/feed/v1/terms")).body.products.map((p: any) => p.product)).toEqual(["cadence"])
  })

  it("needs the partner's token", async () => {
    expect((await h.get("/feed/v1/terms", { token: null })).status).toBe(401)
    expect((await h.get("/feed/v1/terms", { token: "b".repeat(43) })).status).toBe(401)
  })

  it("leaves the summary's terms with the fields they had", async () => {
    setTerms("cadence", FIXED)
    const summary = await h.get("/feed/v1/summary")
    expect(summary.body.products.map((p: any) => [p.product, p.currency, p.terms])).toEqual([
      ["cadence", "usd", { rate_bps: 0, months: 1, hold_days: 60 }],
      ["harbor", "usd", { rate_bps: 3000, months: null, hold_days: 60 }],
    ])
    expect(
      problems((loadSchema("feed-v1").$defs as Record<string, Record<string, unknown>>).summary!, summary.body),
    ).toEqual([])
  })

  it("shows a product with no sales in the first currency it pays an amount in", async () => {
    setTerms("cadence", { amounts: { eur: 1400, usd: 1500 }, months: 12, holdDays: 60 })
    const { products } = (await h.get("/feed/v1/summary")).body
    expect(products.map((p: any) => [p.product, p.currency, p.terms.months])).toEqual([
      ["cadence", "eur", 12],
      ["harbor", "usd", null],
    ])
  })
})
