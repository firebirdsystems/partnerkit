import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { configure, program, type ProgramConfig } from "../src/config"
import { publicTotals, roundDown } from "../src/totals"
import { ACME, programPageHarness, type ProgramPageHarness } from "./helpers/program-page-harness"
import { loadSchema, problems } from "./helpers/schema"

const EXAMPLE = program()
const NOW = Date.UTC(2026, 5, 15, 12)
let h: ProgramPageHarness
let n: number

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] })
  configure({ ...ACME, showTotals: true })
  h = programPageHarness()
  n = 0
})
afterEach(() => {
  configure(EXAMPLE)
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function pay(partner: number, cents: number, currency = "usd", at = "2026-05-03T00:00:00.000Z") {
  h.db.raw
    .prepare("INSERT OR IGNORE INTO partners (id, name, email, status, created_at) VALUES (?, 'P', ?, 'active', ?)")
    .run(partner, `p${partner}@example.com`, at)
  h.db.raw
    .prepare("INSERT INTO payouts VALUES (?, ?, ?, ?, ?, ?, 'admin')")
    .run(`po_${++n}`, partner, cents, currency, `PP-${n}`, at)
}
const payFive = (cents = 256_810, currency = "usd") => [1, 2, 3, 4, 5].forEach((p) => pay(p, cents, currency))
const description = async () =>
  (await (await h.call("/.well-known/partner-program.json")).json()) as Record<string, unknown>
const programPage = async () => (await h.call("/program")).text()

describe("roundDown", () => {
  it.each([
    [1_284_050, "usd", 1_200_000],
    [1_299_999, "usd", 1_200_000],
    [1_200_000, "usd", 1_200_000],
    [12_599, "usd", 12_000],
    [9_999, "usd", 9_900],
    [599, "usd", 500],
    [99, "usd", 0],
    [12_840, "jpy", 12_000],
    [12_840_999, "kwd", 12_000_000],
  ])("%i %s is at least %i", (cents, currency, expected) => {
    expect(roundDown(cents, currency)).toBe(expected)
  })
})

describe("public totals", () => {
  it("show partners paid and the rounded amount in the description, which still fits its schema", async () => {
    payFive()
    pay(1, 100)
    const d = await description()
    expect(d.totals).toEqual({
      as_of: "2026-06-01T00:00:00.000Z",
      partners_paid: 5,
      paid_out: [{ currency: "usd", at_least: 1_200_000 }],
    })
    expect(problems(loadSchema("partner-program"), d)).toEqual([])
  })

  it("show on the built-in program page, without decimals", async () => {
    payFive()
    payFive(3_000, "jpy")
    expect(await programPage()).toContain(
      "<p>As of June 1, 2026, we've paid 5 partners at least ¥15,000 and $12,000 in all.</p>",
    )
  })

  it.each([
    ["not set", ACME],
    ["false", { ...ACME, showTotals: false }],
  ] as [string, ProgramConfig][])("stay private when showTotals is %s", async (_, config) => {
    configure(config)
    payFive()
    expect(await description()).not.toHaveProperty("totals")
    expect(await programPage()).not.toContain("we've paid")
  })

  it("stay private until 5 different partners have been paid", async () => {
    for (const p of [1, 2, 3, 4, 4, 4]) pay(p, 100_000)
    expect(await description()).not.toHaveProperty("totals")
    expect(await programPage()).not.toContain("we've paid")
  })

  it("leave out a currency that too few partners were paid in", async () => {
    payFive()
    pay(6, 777_700, "eur")
    expect((await publicTotals(h.env))!).toMatchObject({
      partners_paid: 5,
      paid_out: [{ currency: "usd", at_least: 1_200_000 }],
    })
  })

  it("don't count this month's payouts until the next", async () => {
    payFive()
    for (const p of [1, 2, 3, 4, 6]) pay(p, 180_000, "usd", "2026-06-01T00:00:00.000Z")
    expect((await publicTotals(h.env))!.partners_paid).toBe(5)
    vi.setSystemTime(Date.UTC(2026, 6, 2))
    expect(await publicTotals(h.env)).toEqual({
      as_of: "2026-07-01T00:00:00.000Z",
      partners_paid: 6,
      paid_out: [{ currency: "usd", at_least: 2_100_000 }],
    })
  })

  it("give one answer for a month even if a payout stamped in it is written after it ended", async () => {
    payFive()
    for (const p of [1, 2, 3, 4, 6]) pay(p, 180_000, "usd", "2026-06-10T00:00:00.000Z")
    // Each Worker instance keeps its own answer; a new wrapper around the database stands for another instance.
    const instance = () => ({ ...h.env, DB: { ...h.env.DB! } })
    vi.setSystemTime(Date.UTC(2026, 6, 1, 0, 0, 1))
    const early = await publicTotals(instance())
    expect(early).toMatchObject({ as_of: "2026-06-01T00:00:00.000Z", paid_out: [{ at_least: 1_200_000 }] })
    pay(7, 500_000, "usd", "2026-06-30T23:59:59.999Z")
    vi.setSystemTime(Date.UTC(2026, 6, 1, 23, 59, 59, 999))
    expect(await publicTotals(instance())).toEqual(early)
    // Once the day is up, June appears whole, with the late payout among the others.
    vi.setSystemTime(Date.UTC(2026, 6, 2))
    expect(await publicTotals(instance())).toMatchObject({
      as_of: "2026-07-01T00:00:00.000Z",
      partners_paid: 7,
      paid_out: [{ at_least: 2_600_000 }],
    })
  })

  it("don't change for a month that paid fewer than 5 partners, until later months make up the number", async () => {
    payFive(1_000)
    const before = {
      as_of: "2026-06-01T00:00:00.000Z",
      partners_paid: 5,
      paid_out: [{ currency: "usd", at_least: 5_000 }],
    }
    expect(await publicTotals(h.env)).toEqual(before)
    // One partner paid $25 in June: $75 would give the payout away.
    pay(1, 2_500, "usd", "2026-06-10T00:00:00.000Z")
    vi.setSystemTime(Date.UTC(2026, 6, 15))
    expect(await publicTotals(h.env)).toEqual(before)
    // The same partner again, and three more: still only four.
    for (const p of [1, 6, 7, 8]) pay(p, 2_500, "usd", "2026-07-10T00:00:00.000Z")
    vi.setSystemTime(Date.UTC(2026, 7, 15))
    expect(await publicTotals(h.env)).toEqual(before)
    pay(9, 2_500, "usd", "2026-08-10T00:00:00.000Z")
    vi.setSystemTime(Date.UTC(2026, 8, 15))
    expect(await publicTotals(h.env)).toEqual({
      as_of: "2026-09-01T00:00:00.000Z",
      partners_paid: 9,
      paid_out: [{ currency: "usd", at_least: 20_000 }],
    })
  })

  it("batch each currency on its own", async () => {
    payFive(1_000)
    for (const p of [1, 2, 3, 4]) pay(p, 1_000, "eur", "2026-04-10T00:00:00.000Z")
    expect((await publicTotals(h.env))!.paid_out).toEqual([{ currency: "usd", at_least: 5_000 }])
    pay(5, 1_000, "eur", "2026-06-10T00:00:00.000Z")
    vi.setSystemTime(Date.UTC(2026, 6, 15))
    expect((await publicTotals(h.env))!.paid_out).toEqual([
      { currency: "eur", at_least: 5_000 },
      { currency: "usd", at_least: 5_000 },
    ])
  })

  it("are dated by the latest month in any currency, and listed by currency", async () => {
    vi.setSystemTime(Date.UTC(2026, 6, 15))
    for (const p of [1, 2, 3, 4, 5]) {
      pay(p, 1_000, "usd", "2026-04-10T00:00:00.000Z")
      pay(p, 1_000, "usd", "2026-06-10T00:00:00.000Z")
      pay(p, 1_000, "eur", "2026-05-10T00:00:00.000Z")
    }
    expect(await publicTotals(h.env)).toEqual({
      as_of: "2026-07-01T00:00:00.000Z",
      partners_paid: 5,
      paid_out: [
        { currency: "eur", at_least: 5_000 },
        { currency: "usd", at_least: 10_000 },
      ],
    })
  })

  it("carry a payout made in December into the new year", async () => {
    vi.setSystemTime(Date.UTC(2027, 0, 2))
    for (const p of [1, 2, 3, 4, 5]) pay(p, 1_000, "usd", "2026-12-31T23:59:59.999Z")
    expect((await publicTotals(h.env))!.as_of).toBe("2027-01-01T00:00:00.000Z")
  })

  it("read the database once a month, however many visits", async () => {
    payFive()
    const prepare = vi.spyOn(h.env.DB!, "prepare")
    await programPage()
    await programPage()
    await description()
    expect(prepare).toHaveBeenCalledTimes(1)
  })

  it("are left out while the database fails, and come back after", async () => {
    payFive()
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const prepare = vi.spyOn(h.env.DB!, "prepare").mockImplementation(() => {
      throw new Error("down")
    })
    expect(await description()).not.toHaveProperty("totals")
    expect((await h.call("/program")).status).toBe(200)
    expect(error).toHaveBeenCalledWith("[totals] failed:", "down")
    prepare.mockRestore()
    expect(await description()).toHaveProperty("totals")
  })

  it("need no database to be left out", async () => {
    h.env = {}
    expect(await description()).not.toHaveProperty("totals")
  })
})
