import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { recordPayout } from "../src/commissions"
import { insertCommission } from "./helpers/fixtures"
import { harness, type Harness } from "./helpers/portal-harness"

let h: Harness
let id: number
let cookie: string
beforeEach(async () => {
  h = harness()
  id = h.addPartner()
  cookie = await h.signIn()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const get = async (path: string) => {
  const res = await h.call(path, { cookie })
  expect(res.status).toBe(200)
  return res
}

describe("CSV downloads", () => {
  it("serves each download as a named attachment with CRLF line endings", async () => {
    insertCommission(h.db, { id: "pi_1", partner_id: id, state: "payable" })
    await recordPayout(h.env, id, "usd", "PP-3", "admin@x")
    insertCommission(h.db, { id: "pi_2", partner_id: id })
    for (const [path, name, header] of [
      [
        "/portal/referrals.csv",
        "referrals.csv",
        "id,date,product,plan,amount,currency,state,payable_from,payout_id,campaign",
      ],
      ["/portal/payouts.csv", "payouts.csv", "id,date,amount,currency,paypal_reference,commissions"],
    ]) {
      const res = await get(path)
      expect(res.headers.get("Content-Type")).toBe("text/csv; charset=utf-8")
      expect(res.headers.get("Content-Disposition")).toBe(`attachment; filename="${name}"`)
      expect(res.headers.get("Cache-Control")).toBe("no-store")
      const body = await res.text()
      expect(body.startsWith(`${header}\r\n`)).toBe(true)
      expect(body.endsWith("\r\n")).toBe(true)
      expect(body.endsWith("\r\n\r\n")).toBe(false)
    }
  })
})

describe("referrals.csv", () => {
  it("exports the referrals inside a date range", async () => {
    insertCommission(h.db, { id: "pi_1", partner_id: id, plan: '=HYPERLINK("x")', paid_at: "2026-03-05T00:00:00.000Z" })
    insertCommission(h.db, { id: "pi_2", partner_id: id, paid_at: "2026-04-05T00:00:00.000Z" })
    const res = await h.call("/portal/referrals.csv?from=2026-03-01&to=2026-03-31", { cookie })
    expect(res.headers.get("Content-Type")).toContain("text/csv")
    const lines = (await res.text()).trim().split("\r\n")
    expect(lines[0]).toBe("id,date,product,plan,amount,currency,state,payable_from,payout_id,campaign")
    expect(lines).toHaveLength(2)
    expect(lines[1]).toMatch(/^c_[0-9a-f]{16},2026-03-05,harbor,"'=HYPERLINK\(""x""\)",30\.00,USD,held,/)
  })

  it("takes from and to as whole days, inclusive", async () => {
    insertCommission(h.db, { id: "pi_feb", partner_id: id, paid_at: "2026-02-28T23:59:59.000Z" })
    insertCommission(h.db, { id: "pi_first", partner_id: id, paid_at: "2026-03-01T00:00:00.000Z" })
    insertCommission(h.db, { id: "pi_last", partner_id: id, paid_at: "2026-03-31T23:59:59.000Z" })
    insertCommission(h.db, { id: "pi_apr", partner_id: id, paid_at: "2026-04-01T00:00:00.000Z" })
    const dates = async (q: string) =>
      (await (await get(`/portal/referrals.csv${q}`)).text())
        .trim()
        .split("\r\n")
        .slice(1)
        .map((l) => l.split(",")[1])
        .sort()
    expect(await dates("?from=2026-03-01&to=2026-03-31")).toEqual(["2026-03-01", "2026-03-31"])
    expect(await dates("?from=2026-03-01")).toEqual(["2026-03-01", "2026-03-31", "2026-04-01"])
    expect(await dates("?to=2026-03-31")).toEqual(["2026-02-28", "2026-03-01", "2026-03-31"])
  })

  it("ignores a from or to that isn't exactly a YYYY-MM-DD date", async () => {
    insertCommission(h.db, { id: "pi_1", partner_id: id, paid_at: "2026-03-05T00:00:00.000Z" })
    for (const q of [
      "from=2026-03-05T12:00:00Z",
      "from=%2B002026-03-06",
      "from=March%206%2C%202026",
      "to=2026-03-04x",
      "to=2026-13-01",
    ]) {
      const lines = (await (await get(`/portal/referrals.csv?${q}`)).text()).trim().split("\r\n")
      expect(lines, q).toHaveLength(2)
    }
  })

  it("leaves an unpaid referral's payout cell empty", async () => {
    insertCommission(h.db, {
      id: "pi_1",
      partner_id: id,
      paid_at: "2026-03-05T00:00:00.000Z",
      payable_at: "2026-05-04T00:00:00.000Z",
    })
    const line = (await (await get("/portal/referrals.csv")).text()).split("\r\n")[1]
    expect(line).toMatch(/,30\.00,USD,held,2026-05-04,,$/)
  })

  it("writes a clawback's negative amount as a number", async () => {
    insertCommission(h.db, { id: "pi_1", partner_id: id, state: "paid" })
    insertCommission(h.db, {
      id: "pi_1:adj:1",
      parent_id: "pi_1",
      partner_id: id,
      plan: "Refund",
      amount_cents: -500,
      earned_cents: -500,
      state: "payable",
    })
    const csv = await (await h.call("/portal/referrals.csv", { cookie })).text()
    expect(csv).toMatch(/,Refund,-5\.00,USD,payable,/)
  })

  it("prefixes a cell that starts like a formula", async () => {
    const plans = ["+1", "-1", "@x", "\tx"]
    plans.forEach((plan, i) =>
      insertCommission(h.db, { id: `pi_${i}`, partner_id: id, plan, paid_at: `2026-03-0${i + 1}T00:00:00.000Z` }),
    )
    const body = await (await get("/portal/referrals.csv")).text()
    for (const cell of ["'+1", "'-1", "'@x", "'\tx"]) {
      expect(body).toContain(cell)
    }
  })

  it("quotes commas, quotes and line breaks", async () => {
    const plans = ["a,b", 'say "hi"', "two\nlines", "plain"]
    plans.forEach((plan, i) =>
      insertCommission(h.db, { id: `pi_${i}`, partner_id: id, plan, paid_at: `2026-03-0${i + 1}T00:00:00.000Z` }),
    )
    const body = await (await get("/portal/referrals.csv")).text()
    for (const cell of ['"a,b"', '"say ""hi"""', '"two\nlines"', ",plain,"]) {
      expect(body).toContain(cell)
    }
  })
})

describe("payouts.csv", () => {
  it("writes one row per payout", async () => {
    insertCommission(h.db, { id: "pi_1", partner_id: id, state: "payable" })
    const result = await recordPayout(h.env, id, "usd", "PP-9", "admin@x")
    expect(result.ok).toBe(true)
    const poId = (result as { id: string }).id
    const csv = await (await get("/portal/payouts.csv")).text()
    expect(csv.split("\r\n")[1]).toMatch(new RegExp(`^${poId},\\d{4}-\\d{2}-\\d{2},30\\.00,USD,PP-9,1$`))
  })

  it("filters payouts by date", async () => {
    insertCommission(h.db, { id: "pi_1", partner_id: id, state: "payable" })
    await recordPayout(h.env, id, "usd", "PP-4", "admin@x")
    const today = new Date().toISOString().slice(0, 10)
    const lines = async (q: string) =>
      (await (await get(`/portal/payouts.csv?${q}`)).text()).trim().split("\r\n").length
    expect(await lines(`from=${today}&to=${today}`)).toBe(2)
    expect(await lines("to=2000-01-01")).toBe(1)
  })
})
