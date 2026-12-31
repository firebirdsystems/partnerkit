/**
 * Upgrading an install that is in use. Each database in tests/fixtures/installs was left by an earlier
 * release's own code (scripts/capture-old-installs.mjs). It gets the schema files it lacks, as
 * `npm run deploy` applies them, and then carries on under today's code. The other tests start empty.
 */
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import pkg from "../package.json"
import { recordPayout, sweep } from "../src/commissions"
import { createProgram } from "../src/index"
import { forgetFile, openFiles } from "../src/paypal-file"
import { createD1 } from "./helpers/d1"
import { SESSION, atLeast, deliver, envFor, invoice, programAt, purchase, refund, stripeApi } from "./upgrade/history"

type Row = Record<string, string | number | null>
interface Install {
  version: string
  /** The schema files that release shipped. */
  schema: string[]
  tables: Record<string, Row[]>
}

const SCHEMA = path.resolve(import.meta.dirname, "../schema")
const INSTALLS = path.resolve(import.meta.dirname, "fixtures/installs")
const installs = readdirSync(INSTALLS)
  .sort()
  .map((f) => JSON.parse(readFileSync(path.join(INSTALLS, f), "utf8")) as Install)

const apply = (raw: DatabaseSync, files: string[]) => {
  for (const file of files) raw.exec(readFileSync(path.join(SCHEMA, file), "utf8"))
}

/** The install as its release left it, then with the rest of today's schema. */
function upgrade({ schema, tables }: Install) {
  const raw = new DatabaseSync(":memory:")
  // Off while the captured rows go in, as they are in no particular order.
  raw.exec("PRAGMA foreign_keys = OFF")
  apply(raw, schema)
  for (const [table, rows] of Object.entries(tables))
    for (const row of rows) {
      const columns = Object.keys(row)
      raw
        .prepare(`INSERT INTO "${table}" (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
        .run(...Object.values(row))
    }
  raw.exec("PRAGMA foreign_keys = ON")
  apply(
    raw,
    readdirSync(SCHEMA)
      .filter((f) => f.endsWith(".sql") && !schema.includes(f))
      .sort(),
  )
  return createD1(raw)
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(stripeApi))
  vi.spyOn(console, "warn").mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it("has an install to upgrade from the first release on", () => {
  expect(installs.map((i) => i.version)).toContain("0.1.0")
})

describe.each(installs)("an install of $version, upgraded", (install) => {
  const { version, tables } = install
  const service = createProgram(programAt(pkg.version))
  let db: ReturnType<typeof upgrade>
  let env: ReturnType<typeof envFor>

  beforeEach(() => {
    db = upgrade(install)
    env = envFor(db)
  })

  const balance = (partner: number, currency: string) => {
    const rows = db.raw
      .prepare(
        "SELECT state, SUM(amount_cents) AS cents FROM commissions WHERE partner_id = ? AND currency = ? GROUP BY state",
      )
      .all(partner, currency) as { state: string; cents: number }[]
    const of = (state: string) => rows.find((r) => r.state === state)?.cents ?? 0
    return { held: of("held"), payable: of("payable"), paid: of("paid") }
  }
  const commission = (id: string) => db.raw.prepare("SELECT * FROM commissions WHERE id = ?").get(id) as Row | undefined
  const send = (product: string, evt: object) => deliver(service, env, product, evt)
  const page = async (path: string) => {
    const res = await service.fetch(
      new Request(`https://partners.works.example${path}`, {
        headers: { Cookie: `__Host-partner_session=${SESSION}` },
      }),
      env,
      { waitUntil() {} },
    )
    return { status: res.status, text: await res.text() }
  }
  // 30.00 held in each case, then what the later releases' own kinds of sale earned.
  const held = 3000 + (atLeast(version, "0.5.0") ? 3000 : 0) + (atLeast(version, "0.6.0") ? 1500 : 0)

  it("keeps every row as it was", () => {
    for (const [table, before] of Object.entries(tables)) {
      const after = db.raw.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all() as Row[]
      expect(after.length, table).toBe(before.length)
      before.forEach((row, i) => expect(after[i], table).toMatchObject(row))
    }
    expect(db.raw.prepare("PRAGMA foreign_key_check").all()).toEqual([])
    expect(db.raw.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" })
  })

  it("owes and has paid the same", () => {
    // Paid: 2.00 and 90.00. Payable: 90.00, less half of the 90.00 paid.
    expect(balance(1, "usd")).toEqual({ held, payable: 4500, paid: 9200 })
    expect(balance(2, "eur")).toEqual({ held: 0, payable: 4000, paid: 0 })
  })

  it("shows a partner who was signed in the same figures", async () => {
    const overview = await page("/portal")
    expect(overview.status).toBe(200)
    expect(overview.text).toContain("Hi, Sarah")
    expect((await page("/portal/payouts")).text).toContain("$92.00")
    const referrals = await page("/portal/referrals")
    expect(referrals.status).toBe(200)
    expect(referrals.text).toContain("-$45.00")
    for (const path of ["/portal/links", "/portal/campaigns", "/portal/account"])
      expect((await page(path)).status, path).toBe(200)
  })

  it("knows an event it has already handled", async () => {
    expect(await send("harbor", purchase("pi_paid", "sarah", 30000, "2026-06-02"))).toBe("duplicate event")
    // And the sale itself, under an event id it hasn't seen.
    const again = { ...purchase("pi_paid", "sarah", 30000, "2026-06-02"), id: "evt_new" }
    expect(await send("harbor", again)).toBe("duplicate")
  })

  it("goes on paying a running subscription, for as long as it had left", async () => {
    expect(await send("cadence", invoice("in_2", "sarah", "cus_ann", 1000, "2026-07-01"))).toBe("recorded")
    expect(commission("in_2")).toMatchObject({ amount_cents: 200, state: "held" })
    // The 12 months began in June, before the upgrade.
    expect(await send("cadence", invoice("in_12", "sarah", "cus_ann", 1000, "2027-05-01"))).toBe("recorded")
    expect(await send("cadence", invoice("in_13", "sarah", "cus_ann", 1000, "2027-06-01"))).toBe("outside_window")
  })

  it("credits the codes, and the partner's own rate, that it had", async () => {
    expect(await send("harbor", purchase("pi_new", "sarahold", 10000, "2026-09-10"))).toBe("recorded")
    expect(commission("pi_new")).toMatchObject({ partner_id: 1, amount_cents: 3000 })
    expect(await send("harbor", purchase("pi_new_tom", "tomtom", 10000, "2026-09-10"))).toBe("recorded")
    expect(commission("pi_new_tom")).toMatchObject({ partner_id: 2, amount_cents: 4000 })
  })

  it("takes a refund off a sale made before, held or paid out", async () => {
    await send("harbor", refund("pi_held", 10000, 10000, "2026-09-10"))
    expect(commission("pi_held")).toMatchObject({ state: "reversed", reversed_reason: "refund" })
    // The other half of the sale that was half refunded: the rest of its 90.00 comes off.
    await send("harbor", refund("pi_paid", 30000, 30000, "2026-09-11"))
    expect(balance(1, "usd")).toEqual({ held: held - 3000, payable: 0, paid: 9200 })
  })

  it("pays out what was owed, once what was held can be paid", async () => {
    await sweep(env, "2027-01-01T00:00:00.000Z")
    // Some releases had a PayPal file open, with Sarah's payment in it. Until it is forgotten, a payment by hand
    // would be a second one.
    for (const [currency, file] of await openFiles(env)) {
      expect(await recordPayout(env, 1, currency, "PAYPAL-0", "owner@works.example")).toMatchObject({
        ok: false,
        error: expect.stringContaining("in the open PayPal file"),
      })
      await forgetFile(env, currency, file.at)
    }
    // An id used before the upgrade can't be used again, in any letter case. Tried while there is a balance to
    // pay: without one, it would be refused for that.
    expect(await recordPayout(env, 1, "usd", "paypal-1", "owner@works.example")).toEqual({
      ok: false,
      error: "A payout with PayPal reference paypal-1 is already recorded.",
    })
    expect(await recordPayout(env, 1, "usd", "PAYPAL-2", "owner@works.example")).toMatchObject({
      ok: true,
      amountCents: 4500 + held,
    })
    expect(await recordPayout(env, 2, "eur", "PAYPAL-3", "owner@works.example")).toMatchObject({
      ok: true,
      amountCents: 4000,
    })
  })

  it.runIf(atLeast(version, "0.6.0"))("pays a fixed amount on the first payment only, across the upgrade", async () => {
    expect(commission("in_quill")).toMatchObject({ amount_cents: 1500, fixed_cents: 1500 })
    expect(await send("quill", invoice("in_quill_2", "sarah", "cus_bob", 900, "2026-09-23"))).toBe("outside_window")
  })
})
