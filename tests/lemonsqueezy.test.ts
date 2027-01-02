/** `npx partnerkit lemonsqueezy`, against answers in the shape of Lemon Squeezy's API documentation. */
import { execFile } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
// @ts-expect-error: plain JavaScript, as Node runs it from node_modules
import { convert, estimateRate, main, readProducts } from "../bin/lemonsqueezy.mjs"
import { IMPORT_PATH } from "../src/admin/import"
import { setupAdmin, textRowsAfter } from "./helpers/admin-harness"

const t = setupAdmin()
const affiliate = (id: string, a: Record<string, unknown> = {}) => ({
  type: "affiliates",
  id,
  attributes: {
    store_id: 1,
    user_name: `Person ${id}`,
    user_email: `p${id}@example.com`,
    status: "active",
    products: null,
    total_earnings: 0,
    unpaid_earnings: 0,
    ...a,
  },
})
let n = 0
const order = (affiliate_id: number | null, o: Record<string, unknown> = {}) => ({
  type: "orders",
  id: String(++n),
  attributes: {
    affiliate_id,
    referral_amount: affiliate_id && 300,
    status: "paid",
    total: 1200,
    tax: 200,
    created_at: "2026-10-01T00:00:00.000000Z",
    first_order_item: { product_id: 5 },
    ...o,
  },
})
type Order = ReturnType<typeof order>
const estimate = (...orders: Order[]) => estimateRate(orders.map((o) => o.attributes))

describe("an affiliate's rate", () => {
  const day = (d: number) => `2026-10-${String(d).padStart(2, "0")}T00:00:00.000000Z`
  /** Orders by their price before tax and what they paid, newest first. */
  const from = (...sales: [base: number, paid: number | null][]) =>
    estimate(
      ...sales.map(([base, paid], i) =>
        order(1, { total: base + 200, tax: 200, referral_amount: paid, created_at: day(30 - i) }),
      ),
    )

  it("is what they were paid of the price before tax", () => {
    expect(from([1000, 300], [2000, 600])).toEqual({ rate: 30, sure: true, note: "30%, worked out from 2 orders" })
  })

  it("is found again from any orders it paid, however a commission is rounded", () => {
    for (const rate of [5, 10, 12.5, 15, 20, 22.5, 30, 33, 40, 50, 100])
      for (const round of [Math.round, Math.floor, Math.ceil]) {
        const bases = [999, 1999, 4900, 9900]
        const found = from(...bases.map((b): [number, number] => [b, Math.min(b, round((b * rate) / 100))]))
        expect(found, `${rate} ${round.name}`).toMatchObject({ rate, sure: true })
      }
  })

  it("is never wrong without saying to check it, for a whole or a half percentage", () => {
    let sure = 0
    for (let base = 100; base <= 1200; base += 7)
      for (let rate = 5; rate <= 60; rate += 0.5) {
        const at = (b: number): [number, number] => [b, Math.round((b * rate) / 100)]
        const found = from(at(base), at(base + 100))
        if (found.sure) sure++
        if (found.sure) expect(found.rate, `${rate}% of ${base}`).toBe(rate)
      }
    expect(sure).toBeGreaterThan(5000)
  })

  it("has to be checked when a flat amount would explain the orders too", () => {
    const note = expect.stringContaining("it may be a flat 3.00")
    // One order, one price, and prices or commissions a cent apart.
    expect(from([1000, 300])).toMatchObject({ rate: 30, sure: false, note })
    expect(from([1000, 300], [1000, 300])).toMatchObject({ rate: 30, sure: false, note })
    expect(from([1000, 300], [999, 299])).toMatchObject({ rate: 30, sure: false, note })
    expect(from([1000, 300], [5000, 1500]).sure).toBe(true)
  })

  it("isn't thrown by a cent", () => {
    expect(from([200, 25]).rate).toBe(12.5)
    expect(from([833, 250], [834, 250], [5000, 1500])).toMatchObject({ rate: 30, sure: true })
  })

  it("is the newest orders', saying when earlier ones differ", () => {
    expect(from([1000, 300], [2000, 600], [1000, 200])).toEqual({
      rate: 30,
      sure: false,
      note: "30%, worked out from 2 orders; earlier orders paid another rate",
    })
    // Whatever order they come in.
    const old = order(1, { referral_amount: 200, created_at: day(1) })
    expect(estimate(old, order(1, { created_at: day(2) })).rate).toBe(30)
  })

  it("has to be checked when the orders are small, or it isn't round", () => {
    expect(from([150, 34])).toMatchObject({ sure: false, note: expect.stringContaining("from 22.0% to 23.3%") })
    expect(from([100000, 22220])).toMatchObject({ rate: 22.22, sure: false })
  })

  it("leaves out orders that can't say, and is blank without any", () => {
    const none = { rate: null, sure: false, note: "no orders to work it out from" }
    expect(estimate()).toEqual(none)
    expect(estimate(order(1, { status: "refunded" }))).toEqual(none)
    expect(from([0, 0], [1000, 0], [1000, null], [1000, 1001])).toEqual(none)
  })

  it("is blank when every order paid the same whatever its price", () => {
    expect(from([1000, 300], [5000, 300])).toMatchObject({ rate: null, note: expect.stringContaining("same 3.00") })
  })
})

describe("--product", () => {
  it("names a product, and the Lemon Squeezy products that are it", () => {
    expect(readProducts(["notes"])).toEqual([{ id: "notes", from: null }])
    expect(readProducts(["notes=1,2", "atlas=3"])).toEqual([
      { id: "notes", from: new Set(["1", "2"]) },
      { id: "atlas", from: new Set(["3"]) },
    ])
    expect(() => readProducts(["notes", "atlas=3"])).toThrow("With several products")
    expect(() => readProducts(["notes=1", "notes=2"])).toThrow("Give notes once")
    expect(() => readProducts(["notes=x"])).toThrow("isn't like")
  })
})

describe("the CSV", () => {
  it("is taken by the admin's import page", async () => {
    const { csv } = convert(
      [affiliate("1234", { user_name: '=Ana "A", B' }), affiliate("77")],
      [order(1234), order(null)],
      [{ id: "harbor", from: null }],
    )
    expect(csv).toContain(`"'=Ana ""A"", B",p1234@example.com,1234,30,`)
    const html = await (await t.post(IMPORT_PATH, { csv, step: "" })).text()
    const rows = textRowsAfter(html, "Add 2 partners?</h1>")
    expect(rows[0]!.slice(1, 5)).toEqual(["p1234@example.com", "none", "1234", "30%"])
    expect(rows[1]!.slice(1, 4)).toEqual(["p77@example.com", "none", "AFF-77"])
  })

  it("has active affiliates with an email, and says who was left out or is owed", () => {
    const { csv, added, said } = convert(
      [
        affiliate("1001"),
        affiliate("1002", { status: "pending" }),
        affiliate("1003", { status: "disabled", unpaid_earnings: 500 }),
        affiliate("1004", { user_email: null }),
      ],
      null,
      [],
    )
    expect(added).toBe(1)
    expect(csv).toBe("name,email,code,notes\nPerson 1001,p1001@example.com,1001,Lemon Squeezy affiliate 1001.\n")
    expect(said).toMatchObject({ inactive: 2, noEmail: ["Person 1004"], unpaid: ["Person 1003: 5.00"] })
  })

  it("doesn't use an email as a name, which a product's site can show", () => {
    const { csv, said } = convert([affiliate("1001", { user_name: " " })], null, [])
    expect(csv).toContain("\nAffiliate 1001,p1001@example.com,")
    expect(said.unnamed).toEqual(["Affiliate 1001: p1001@example.com"])
  })

  it("takes control characters out of a name, and leaves out orders nobody referred", () => {
    const list = [affiliate("1001", { user_name: "An\u001b[2Ja\n  Lee\u0085" })]
    const { csv } = convert(list, [order(null), order(1001)], readProducts(["notes"]))
    expect(csv).toBe(
      'name,email,code,rate:notes,notes\nAn [2Ja Lee,p1001@example.com,1001,30,"Lemon Squeezy affiliate 1001. Rate for notes: 30%, worked out from 1 order; it may be a flat 3.00, as no two orders paid different amounts."\n',
    )
  })

  it("says who was limited to some products", () => {
    const list = [affiliate("1001", { products: [{ id: 5 }] }), affiliate("1002", { products: [] }), affiliate("1003")]
    expect(convert(list, null, []).said.limited).toEqual(["Person 1001"])
  })

  it("keeps to the products named", () => {
    const orders = [order(1001), order(1001, { referral_amount: 100, first_order_item: { product_id: 6 } })]
    const { csv } = convert([affiliate("1001")], orders, readProducts(["notes=5", "atlas=6"]))
    expect(csv).toContain(",1001,30,10,")
  })
})

describe("the command", () => {
  let dir: string
  let out: string
  let asked: URL[]
  let stores: { id: string; attributes: { name: string } }[]
  let lists: Record<string, unknown[]>
  let answer: (url: URL) => Response | null
  const said: string[] = []
  const run = (...args: string[]) =>
    main(["--out", out, ...args], { LEMONSQUEEZY_API_KEY: "key_1" }, (s: string) => said.push(s))

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "partnerkit-"))
    out = join(dir, "out.csv")
    asked = []
    said.length = 0
    stores = [{ id: "1", attributes: { name: "Mine" } }]
    answer = () => null
    lists = {
      affiliates: Array.from({ length: 3 }, (_, i) => affiliate(String(2000 + i))),
      orders: [order(2000)],
    }
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input))
      asked.push(url)
      expect(url.origin).toBe("https://api.lemonsqueezy.com")
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer key_1")
      expect(init?.method ?? "GET").toBe("GET")
      const other = answer(url)
      if (other) return other
      const all = url.pathname === "/v1/stores" ? stores : lists[url.pathname.slice(4)]!
      // Two to a page, whatever was asked for.
      const page = Number(url.searchParams.get("page[number]"))
      return Response.json({
        data: all.slice((page - 1) * 2, page * 2),
        meta: { page: { currentPage: page, lastPage: Math.max(1, Math.ceil(all.length / 2)) } },
      })
    })
  })
  afterEach(() => rmSync(dir, { recursive: true }))

  it("reads every page and writes a file only its owner can read", async () => {
    await run("--product", "notes")
    expect(readFileSync(out, "utf8").trim().split("\n")).toHaveLength(4)
    expect(statSync(out).mode & 0o777).toBe(0o600)
    expect(
      asked.filter((u) => u.pathname === "/v1/affiliates").map((u) => u.searchParams.get("filter[store_id]")),
    ).toEqual(["1", "1"])
    expect(said.join("\n")).toContain("Wrote 3 active affiliates")
  })

  it("tells the seller everything to look at", async () => {
    lists.affiliates = [
      affiliate("2000"),
      affiliate("12", { user_name: "Short" }),
      affiliate("2001", { user_name: null, products: [{ id: 5 }] }),
      affiliate("2002", { user_email: "" }),
      affiliate("2003", { status: "disabled", unpaid_earnings: 1250 }),
    ]
    await run("--product", "notes")
    expect(said.join("\n")).toBe(`Wrote 3 active affiliates to ${out}.
Left out 1 pending or disabled.

With no name. A product's site can show it to visitors, so put one in the file:
  Affiliate 2001: p2001@example.com

Left out, with no email:
  Person 2002

Given a new code, as partnerkit's have at least 4 characters. Their old links won't credit them:
  Short: aff-12

Check these rates:
  Person 2000, notes: 30%, worked out from 1 order; it may be a flat 3.00, as no two orders paid different amounts
  Short, notes: no orders to work it out from
  Affiliate 2001, notes: no orders to work it out from

Limited to some products in Lemon Squeezy. In partnerkit they earn on them all, unless you give a rate of 0:
  Affiliate 2001

Still unpaid in Lemon Squeezy. partnerkit doesn't take these over, so settle them there:
  Person 2003: 12.50

Check the file, then paste it into Import partners in your admin: /admin/import`)
  })

  it("writes no file when there is nobody to write", async () => {
    lists.affiliates = []
    await run()
    expect(said).toEqual(["There are no active affiliates to write."])
    expect(() => statSync(out)).toThrow()
  })

  it("gives up on a server that keeps failing, and on an answer that isn't a list", async () => {
    answer = () => Response.json({ errors: [] })
    await expect(run()).rejects.toThrow("had no list in it")
    answer = () => new Response("", { status: 503, headers: { "Retry-After": "0.001" } })
    await expect(run()).rejects.toThrow("answered 503 for stores. Nothing was written.")
    expect(asked.filter((u) => u.pathname === "/v1/stores")).toHaveLength(6)
  })

  it("doesn't read orders when no rates are wanted", async () => {
    await run()
    expect(asked.some((u) => u.pathname === "/v1/orders")).toBe(false)
    expect(said.join("\n")).toContain("No rates: everyone gets the program's.")
  })

  it("doesn't write over a file", async () => {
    writeFileSync(out, "mine")
    await expect(run()).rejects.toThrow("is already there")
    expect(readFileSync(out, "utf8")).toBe("mine")
  })

  it("asks which store when there are several", async () => {
    stores.push({ id: "2", attributes: { name: "Other" } })
    await expect(run()).rejects.toThrow(/Choose a store with --store:\n {2}1 {2}Mine\n {2}2 {2}Other/)
    await run("--store", "2")
    expect(asked.at(-1)!.searchParams.get("filter[store_id]")).toBe("2")
    await expect(run("--store", "9")).rejects.toThrow("The key has no store 9.")
  })

  it("waits when told to slow down", async () => {
    let first = true
    answer = () => {
      if (!first) return null
      first = false
      return new Response("", { status: 429, headers: { "Retry-After": "0.01" } })
    }
    await run()
    expect(said.join("\n")).toContain("Wrote 3")
  })

  it("writes nothing when Lemon Squeezy refuses", async () => {
    answer = () => new Response("", { status: 401 })
    await expect(run()).rejects.toThrow("refused the API key")
    answer = (url) => (url.pathname === "/v1/affiliates" ? new Response("", { status: 404 }) : null)
    await expect(run()).rejects.toThrow("answered 404 for affiliates. Nothing was written.")
    expect(() => statSync(out)).toThrow()
  })

  it("runs from the command line, and needs a key", async () => {
    const bin = join(import.meta.dirname, "../bin/partnerkit.mjs")
    const sh = promisify(execFile)
    const env = { PATH: process.env.PATH }
    expect((await sh(process.execPath, [bin, "--help"], { env })).stdout).toContain("npx partnerkit lemonsqueezy")
    await expect(sh(process.execPath, [bin, "lemonsqueezy"], { env })).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("Set LEMONSQUEEZY_API_KEY"),
    })
  })
})
