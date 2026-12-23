import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { configure, program } from "../src/config"
import { base64url } from "../src/tokens"
import { feedHarness, type FeedHarness } from "./helpers/feed-harness"
import { insertCommission } from "./helpers/fixtures"
import { loadSchema, problems } from "./helpers/schema"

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

describe("the feed against its schema", () => {
  const schema = loadSchema("feed-v1")
  const fits = (def: string, value: unknown) =>
    problems((schema.$defs as Record<string, Record<string, unknown>>)[def]!, value)

  it("matches every v1 response field for field", async () => {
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
