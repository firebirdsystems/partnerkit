/**
 * Real D1, where it could differ from the unit suite's node:sqlite stand-in
 * (tests/helpers/d1.ts): the schema, batch transactions, the SQL the ledger
 * relies on (UPDATE ... FROM with CTEs, INSERT ... RETURNING, partial unique
 * indexes), and D1's error text.
 */
import { env } from "cloudflare:test"
import { beforeEach, describe, expect, it, onTestFinished } from "vitest"
import { recordPayout, recordPayouts, recordSale, sweep } from "../../src/commissions"
import { configure, program } from "../../src/config"
import { isUniqueViolation } from "../../src/d1"
import { REQUESTED_CLASH } from "../../src/partner-data"
import { makeFile, openFiles } from "../../src/paypal-file"
import { addPartner, all, commission, insertCommission, isoIn, resetDb, workerEnv } from "./helpers"

beforeEach(resetDb)

describe("the schema on D1", () => {
  it("creates every table, with none for terms", async () => {
    const tables = (
      await all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite%' AND name <> 'd1_migrations' ORDER BY name",
      )
    ).map((t) => t.name)
    expect(tables).toEqual([
      "agreements",
      "charges",
      "clicks",
      "codes",
      "commissions",
      "disputes",
      "email_change_requests",
      "events",
      "feed_tokens",
      "grant_requests",
      "grants",
      "heartbeats",
      "login_links",
      "notice_recipients",
      "notices",
      "partner_amounts",
      "partner_rates",
      "partners",
      "payout_batches",
      "payout_emails",
      "payouts",
      "paypal_file_rows",
      "promotion_credits",
      "refund_failures",
      "sessions",
      "settings",
      "test_events",
      "test_runs",
      "unrecorded",
      "unrecorded_told",
    ])
  })

  it("enforces foreign keys", async () => {
    await expect(insertCommission({ partner_id: 999 })).rejects.toThrow(/FOREIGN KEY/)
  })

  it("requires codes to be lower case and 4 to 64 characters", async () => {
    const id = await addPartner("sarah")
    for (const bad of ["SARA", "abc", "a".repeat(65)]) {
      await expect(
        env.DB.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES (?, ?, 'x')").bind(bad, id).run(),
      ).rejects.toThrow(/CHECK constraint/)
    }
  })

  it("allows one live code per partner and any number of retired ones", async () => {
    const id = await addPartner("sarah")
    const add = (code: string, disabledAt: string | null) =>
      env.DB.prepare("INSERT INTO codes (code, partner_id, created_at, disabled_at) VALUES (?, ?, 'x', ?)")
        .bind(code, id, disabledAt)
        .run()
    await add("old-one", "2026-01-01")
    await add("old-two", "2026-02-01")
    await expect(add("second-live", null)).rejects.toThrow(/UNIQUE constraint/)
    // A campaign's code is live beside the main one.
    await env.DB.prepare(
      "INSERT INTO codes (code, partner_id, created_at, campaign) VALUES ('sarah-spring', ?, 'x', 'Spring')",
    )
      .bind(id)
      .run()
    await expect(add("third-live", null)).rejects.toThrow(/UNIQUE constraint/)
  })

  it("gives each commission a random public_id by default", async () => {
    await addPartner("sarah")
    await insertCommission({ id: "pi_a" })
    await insertCommission({ id: "pi_b" })
    const [a, b] = [await commission("pi_a"), await commission("pi_b")]
    expect(a!.public_id).toMatch(/^[0-9a-f]{16}$/)
    expect(a!.public_id).not.toBe(b!.public_id)
  })

  it("requires new_email exactly on email_change links", async () => {
    const id = await addPartner("sarah")
    const link = (purpose: string, newEmail: string | null) =>
      env.DB.prepare(
        "INSERT INTO login_links (token_hash, partner_id, created_at, expires_at, purpose, new_email) VALUES (?, ?, 'x', 'y', ?, ?)",
      )
        .bind(crypto.randomUUID(), id, purpose, newEmail)
        .run()
    await expect(link("email_change", null)).rejects.toThrow(/CHECK constraint/)
    await expect(link("sign_in", "x@example.com")).rejects.toThrow(/CHECK constraint/)
    await link("email_change", "x@example.com")
  })
})

describe("requested codes on D1", () => {
  const pending = (email: string, code: string | null) =>
    env.DB.prepare(
      "INSERT INTO partners (name, email, status, requested_code, created_at) VALUES ('P', ?, 'pending', ?, 'x') RETURNING id",
    )
      .bind(email, code)
      .first<{ id: number }>()
      .then((r) => r!.id)
  const clash = (id: number) =>
    env.DB.prepare(`SELECT ${REQUESTED_CLASH} FROM partners p WHERE p.id = ?`)
      .bind(id)
      .first<{ requested_clash: string | null }>()
      .then((r) => r!.requested_clash)

  it("applies the code rule to requested_code on insert and update", async () => {
    for (const [i, bad] of ["SARAH", "Sarah", "abc", "a".repeat(65), "sa rah", "sarah!", "émile"].entries()) {
      await expect(pending(`${i}@example.com`, bad), bad).rejects.toThrow(/CHECK constraint failed: requested_code/)
    }
    const id = await pending("ok@example.com", "sarah-reads_2")
    await expect(
      env.DB.prepare("UPDATE partners SET requested_code = 'Sarah' WHERE id = ?").bind(id).run(),
    ).rejects.toThrow(/CHECK constraint failed: requested_code/)
    await env.DB.prepare("UPDATE partners SET requested_code = NULL, name = 'Q' WHERE id = ?").bind(id).run()
  })

  it("flags a requested code that is taken, even by a retired code", async () => {
    const owner = await addPartner("taken")
    await env.DB.prepare("UPDATE codes SET disabled_at = 'x' WHERE partner_id = ?").bind(owner).run()
    const a = await pending("a@example.com", "taken")
    expect([await clash(a), await clash(owner)]).toEqual(["taken", null])
  })

  it("flags a requested code that another pending application shares", async () => {
    const b = await pending("b@example.com", "podcast")
    const c = await pending("c@example.com", "podcast")
    const d = await pending("d@example.com", "solo")
    const e = await pending("e@example.com", null)
    expect([await clash(b), await clash(c), await clash(d), await clash(e)]).toEqual(["shared", "shared", null, null])
    // Only pending applications count against each other.
    await env.DB.prepare("UPDATE partners SET status = 'disabled' WHERE id = ?").bind(c).run()
    expect(await clash(b)).toBeNull()
  })
})

describe("D1 batches", () => {
  it("refuse an empty list", async () => {
    await expect(env.DB.batch([])).rejects.toThrow()
  })

  it("roll back earlier statements when one fails", async () => {
    await addPartner("sarah")
    await expect(
      env.DB.batch([
        env.DB.prepare(
          "INSERT INTO partners (name, email, status, created_at) VALUES ('Kept?', 'kept@example.com', 'active', 'x')",
        ),
        env.DB.prepare(
          "INSERT INTO partners (name, email, status, created_at) VALUES ('Clash', 'sarah@example.com', 'active', 'x')",
        ),
      ]),
    ).rejects.toThrow()
    expect(await all("SELECT * FROM partners WHERE email = 'kept@example.com'")).toEqual([])
  })

  it("see their own earlier writes", async () => {
    const [, read] = await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO partners (name, email, status, created_at) VALUES ('A', 'a@example.com', 'active', 'x')",
      ),
      env.DB.prepare("SELECT count(*) AS n FROM partners"),
    ])
    expect(read.results).toEqual([{ n: 1 }])
  })

  it("report changes per statement, which recordSale and sweep read", async () => {
    await addPartner("sarah")
    const insert = () =>
      env.DB.prepare(
        "INSERT INTO events (account, id, type, handled_at) VALUES ('cadence', 'evt_1', 't', 'x') ON CONFLICT DO NOTHING",
      )
    const [first, again] = await env.DB.batch([insert(), insert()])
    expect(first.meta.changes).toBe(1)
    // A conflict that does nothing changes nothing: the duplicate path depends on it.
    expect(again.meta.changes).toBe(0)
  })
})

describe("D1 errors", () => {
  it("are unique violations for a UNIQUE clash", async () => {
    await addPartner("sarah")
    const err = await env.DB.prepare(
      "INSERT INTO partners (name, email, status, created_at) VALUES ('X', 'sarah@example.com', 'active', 'x')",
    )
      .run()
      .catch((e: unknown) => e)
    expect(isUniqueViolation(err)).toBe(true)
  })

  it("are unique violations for a primary key clash", async () => {
    await addPartner("sarah")
    await insertCommission({ id: "pi_dup" })
    expect(isUniqueViolation(await insertCommission({ id: "pi_dup" }).catch((e: unknown) => e))).toBe(true)
  })

  it("are not unique violations for a CHECK failure", async () => {
    const err = await env.DB.prepare(
      "INSERT INTO partners (name, email, status, created_at) VALUES ('X', 'x@example.com', 'bogus', 'x')",
    )
      .run()
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect(isUniqueViolation(err)).toBe(false)
  })
})

// tests/helpers/d1.ts copies both behaviours.
describe("D1 binds", () => {
  it("reject undefined instead of storing NULL", () => {
    // It throws at bind(), before anything runs.
    expect(() => env.DB.prepare("SELECT ? AS v").bind(undefined)).toThrow(/D1_TYPE_ERROR/)
  })

  it("store booleans as 1 and 0", async () => {
    expect(await env.DB.prepare("SELECT ? AS t, ? AS f").bind(true, false).first()).toEqual({ t: 1, f: 0 })
  })
})

describe("payouts on D1 (INSERT ... RETURNING and the EXISTS guard in one batch)", () => {
  it("pays every payable row of the partner in that currency", async () => {
    const id = await addPartner("sarah")
    await insertCommission({ id: "pi_1", partner_id: id, state: "payable", amount_cents: 2000 })
    await insertCommission({ id: "pi_2", partner_id: id, state: "payable", amount_cents: 1500 })
    await insertCommission({ id: "pi_held", partner_id: id, state: "held", amount_cents: 9000 })

    const result = await recordPayout(workerEnv, id, "usd", "PP-1", "admin@example.com")
    expect(result).toMatchObject({ ok: true, amountCents: 3500 })
    const payoutId = (result as { id: string }).id
    expect(await all("SELECT id, state, payout_id FROM commissions ORDER BY id")).toEqual([
      { id: "pi_1", state: "paid", payout_id: payoutId },
      { id: "pi_2", state: "paid", payout_id: payoutId },
      { id: "pi_held", state: "held", payout_id: null },
    ])
  })

  it("records nothing below the minimum", async () => {
    const id = await addPartner("sarah")
    await insertCommission({ id: "pi_1", partner_id: id, state: "payable", amount_cents: 2499 })
    expect(await recordPayout(workerEnv, id, "usd", "PP-1", "admin@example.com")).toMatchObject({ ok: false })
    expect(await all("SELECT * FROM payouts")).toEqual([])
    expect((await commission("pi_1"))!.state).toBe("payable")
  })

  it("refuses when the balance isn't the one the admin saw", async () => {
    const id = await addPartner("sarah")
    await insertCommission({ id: "pi_1", partner_id: id, state: "payable", amount_cents: 3000 })
    expect(await recordPayout(workerEnv, id, "usd", "PP-1", "admin@example.com", 2900)).toMatchObject({ ok: false })
    expect(await recordPayout(workerEnv, id, "usd", "PP-1", "admin@example.com", 3000)).toMatchObject({ ok: true })
  })
})

describe("a PayPal file on D1 (rows passed through json_each, checked and written in one statement)", () => {
  it("holds only the balances still as they were seen, and is finished once each has a payout", async () => {
    const amy = await addPartner("amy1")
    const bob = await addPartner("bob1")
    const cat = await addPartner("cat1")
    await env.DB.prepare("UPDATE partners SET paypal_email = name || '@pay.example'").run()
    await insertCommission({ id: "pi_a", partner_id: amy, state: "payable", amount_cents: 3000 })
    await insertCommission({ id: "pi_b", partner_id: bob, state: "payable", amount_cents: 4000 })
    await insertCommission({ id: "pi_c", partner_id: cat, state: "payable", amount_cents: 5000 })
    const rows = [
      { id: amy, email: "Amy1@pay.example", cents: 3000 },
      // Bob's balance is no longer the one seen, and Cat's address isn't.
      { id: bob, email: "Bob1@pay.example", cents: 3999 },
      { id: cat, email: "other@pay.example", cents: 5000 },
    ]
    expect(await makeFile(workerEnv, "usd", rows)).toBe(1)
    // A file is open: nothing is added to it.
    expect(await makeFile(workerEnv, "usd", [{ id: bob, email: "Bob1@pay.example", cents: 4000 }])).toBe(0)
    expect((await openFiles(workerEnv)).get("usd")).toMatchObject({
      rows: [{ id: amy, email: "Amy1@pay.example", cents: 3000 }],
      waiting: [{ id: amy, email: "Amy1@pay.example", cents: 3000 }],
    })

    const at = (await openFiles(workerEnv)).get("usd")!.at
    // A payout that isn't the file's payment leaves it waiting: here, one for another amount, sent by hand.
    expect(await recordPayout(workerEnv, amy, "usd", "PP-0", "admin@x", 1000, true)).toMatchObject({ ok: true })
    expect(await all("SELECT payout_id FROM paypal_file_rows")).toEqual([{ payout_id: null }])
    const paid = await recordPayout(workerEnv, amy, "usd", "PP-1", "admin@x", 3000, true, at)
    expect(await all("SELECT partner_id, payout_id FROM paypal_file_rows")).toEqual([
      { partner_id: amy, payout_id: (paid as { id: string }).id },
    ])
    // Recorded once: a second record of that payment, under another reference, writes no payout.
    await insertCommission({ id: "pi_a2", partner_id: amy, state: "payable", amount_cents: 3000 })
    expect(await recordPayout(workerEnv, amy, "usd", "PP-2", "admin@x", 3000, true, at)).toMatchObject({ ok: false })
    expect(await recordPayout(workerEnv, amy, "usd", "PP-2", "admin@x", 3000, false, at)).toMatchObject({ ok: false })
    expect(await all("SELECT paypal_ref FROM payouts ORDER BY paypal_ref")).toEqual([
      { paypal_ref: "PP-0" },
      { paypal_ref: "PP-1" },
    ])
    expect((await openFiles(workerEnv)).size).toBe(0)
    // A finished file gives way to the next.
    expect(await makeFile(workerEnv, "usd", [{ id: bob, email: "Bob1@pay.example", cents: 4000 }])).toBe(1)
    expect(await all("SELECT partner_id, payout_id FROM paypal_file_rows")).toEqual([
      { partner_id: bob, payout_id: null },
    ])
  })

  it("leaves a payment waiting when its payout is refused", async () => {
    const amy = await addPartner("amy1")
    await env.DB.prepare("UPDATE partners SET paypal_email = 'amy@pay.example'").run()
    await insertCommission({ id: "pi_a", partner_id: amy, state: "payable", amount_cents: 3000 })
    await makeFile(workerEnv, "usd", [{ id: amy, email: "amy@pay.example", cents: 3000 }])
    const at = (await openFiles(workerEnv)).get("usd")!.at
    expect(await recordPayout(workerEnv, amy, "usd", "PP-1", "admin@x", 2900, false, at)).toMatchObject({ ok: false })
    expect(await recordPayout(workerEnv, amy, "usd", "PP-1", "admin@x", 2900, true, at)).toMatchObject({ ok: false })
    expect(await all("SELECT COUNT(*) AS n FROM payouts")).toEqual([{ n: 0 }])
    expect(await all("SELECT payout_id FROM paypal_file_rows")).toEqual([{ payout_id: null }])
  })
})

describe("payments recorded together on D1", () => {
  /** Partners with one payable sale of $30 each. */
  const crowd = async (n: number) => {
    const numbers = `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${n})`
    await env.DB.batch([
      env.DB.prepare(
        `${numbers} INSERT INTO partners (id, name, email, paypal_email, status, created_at)
         SELECT i, 'P' || i, 'p' || i || '@example.com', 'p' || i || '@example.com', 'active', 'x' FROM n`,
      ),
      env.DB.prepare(
        `${numbers} INSERT INTO commissions (id, product, partner_id, code, plan, basis_cents, rate_bps, currency,
           earned_cents, amount_cents, paid_at, window_at, payable_at, state, created_at, updated_at)
         SELECT 'pi_' || i, 'harbor', i, 'x', 'x', 10000, 3000, 'usd', 3000, 3000, 'x', 'x', 'x', 'payable', 'x', 'x' FROM n`,
      ),
    ])
    return Array.from({ length: n }, (_, i) => ({ partnerId: i + 1, cents: 3000, ref: `BATCH/partner-${i + 1}` }))
  }

  it("records a full PayPal file of 5,000, one of them since refunded in part", async () => {
    const payments = await crowd(5000)
    const file = payments.map((p) => ({ id: p.partnerId, email: `p${p.partnerId}@example.com`, cents: p.cents }))
    expect(await makeFile(workerEnv, "usd", file)).toBe(5000)
    const at = (await openFiles(workerEnv)).get("usd")!.at
    await env.DB.prepare("UPDATE commissions SET amount_cents = 1000 WHERE id = 'pi_7'").run()
    const how = { currency: "usd", createdBy: "admin@x", sent: true, fileAt: at, email: { paypal: true } }
    expect(await recordPayouts(workerEnv, payments, how)).toHaveLength(5000)
    expect((await openFiles(workerEnv)).size).toBe(0)
    expect(
      await all(`SELECT (SELECT COUNT(*) FROM payouts) AS payouts, (SELECT COUNT(*) FROM payout_emails) AS emails,
        (SELECT SUM(amount_cents) FROM commissions WHERE state = 'paid') AS paid,
        (SELECT COUNT(DISTINCT payout_id) FROM commissions) AS covered`),
    ).toEqual([{ payouts: 5000, emails: 5000, paid: 15_000_000, covered: 5000 }])
    expect(await all("SELECT partner_id, amount_cents FROM commissions WHERE state = 'payable'")).toEqual([
      { partner_id: 7, amount_cents: -2000 },
    ])
  }, 30_000)

  it("takes the longest references for all 5,000, near D1's limit on a value", async () => {
    const payments = (await crowd(5000)).map((p) => ({ ...p, ref: String(p.partnerId).padEnd(100, "支") }))
    const how = { currency: "usd", createdBy: "admin@x", batch: "b1", email: { paypal: true } }
    expect(await recordPayouts(workerEnv, payments, how)).toHaveLength(5000)
  }, 30_000)

  it("refuses them all when one partner has been paid since the balances were read", async () => {
    const payments = await crowd(3)
    const how = { currency: "usd", createdBy: "admin@x", seen: 0 }
    expect(await recordPayouts(workerEnv, [payments[0]!], how)).toHaveLength(1)
    await env.DB.prepare("UPDATE commissions SET state = 'payable', payout_id = NULL WHERE partner_id = 1").run()
    const again = payments.map((p) => ({ ...p, ref: `again-${p.partnerId}` }))
    expect(await recordPayouts(workerEnv, again, how)).toBe("changed")
    expect(await recordPayouts(workerEnv, again, { ...how, seen: 1 })).toHaveLength(3)
  })

  it("records none when one balance has changed, or one reference is taken", async () => {
    const payments = await crowd(3)
    const how = { currency: "usd", createdBy: "admin@x" }
    expect(await recordPayouts(workerEnv, [...payments.slice(0, 2), { ...payments[2]!, cents: 2900 }], how)).toBe(
      "changed",
    )
    expect(await recordPayouts(workerEnv, [payments[0]!, { ...payments[1]!, ref: "batch/PARTNER-1" }], how)).toBe(
      "used",
    )
    expect(await all("SELECT COUNT(*) AS n FROM payouts")).toEqual([{ n: 0 }])
    expect(await recordPayouts(workerEnv, payments, how)).toHaveLength(3)
  })
})

describe("a PayPal reference on D1", () => {
  it("is refused the second time, in any letter case", async () => {
    const id = await addPartner("sarah")
    await insertCommission({ id: "pi_1", partner_id: id, state: "payable" })
    expect(await recordPayout(workerEnv, id, "usd", "PP-1", "admin@x")).toMatchObject({ ok: true })
    await insertCommission({ id: "pi_2", partner_id: id, state: "payable" })
    expect(await recordPayout(workerEnv, id, "usd", "pp-1", "admin@x")).toEqual({
      ok: false,
      error: "A payout with PayPal reference pp-1 is already recorded.",
    })
    expect(await commission("pi_2")).toMatchObject({ state: "payable", payout_id: null })
  })
})

describe("a payment sent before the balance changed, on D1", () => {
  it("is recorded in full, with the difference carried over", async () => {
    const id = await addPartner("sarah")
    await insertCommission({ id: "pi_1", partner_id: id, state: "payable", amount_cents: 1500 })
    const res = await recordPayout(workerEnv, id, "usd", "PP-1", "admin@x", 3000, true)
    expect(res).toMatchObject({ ok: true, amountCents: 3000 })
    expect(await commission("pi_1:adj:1")).toMatchObject({ state: "payable", amount_cents: -1500, payout_id: null })
    expect(await commission("pi_1:adj:2")).toMatchObject({ state: "paid", amount_cents: 1500 })
  })
})

describe("the commission window on D1 (ids passed through json_each)", () => {
  const invoice = (id: string, at: string) =>
    recordSale(workerEnv, {
      id,
      product: "cadence",
      code: "sarah",
      plan: "Family",
      customerRef: "cus_1",
      chargeId: null,
      paymentIntent: `pi_${id}`,
      basisCents: 20000,
      chargedCents: 20000,
      currency: "usd",
      paidAt: at,
      windowAt: at,
      customerEmail: null,
    })

  it("takes back a paid 13th invoice when the 1st arrives after it", async () => {
    const id = await addPartner("sarah")
    expect(await invoice("in_13", "2027-01-15T10:00:00.000Z")).toBe("recorded")
    expect(await commission("in_13")).toMatchObject({ window_months: 12 })
    await env.DB.prepare("UPDATE commissions SET state = 'payable'").run()
    await recordPayout(workerEnv, id, "usd", "PP-1", "admin@x")
    expect(await invoice("in_1", "2026-01-15T10:00:00.000Z")).toBe("recorded")
    expect(await commission("in_13")).toMatchObject({ state: "paid", reversed_reason: "outside_window" })
    expect(await commission("in_13:adj:1")).toMatchObject({ amount_cents: -4000, state: "payable" })
    expect(await commission("in_1")).toMatchObject({ state: "held" })
  })

  it("pays a fixed amount on the first payment only, the partner's own, whichever payment arrives first", async () => {
    const example = program()
    onTestFinished(() => void configure(example))
    configure({
      ...example,
      products: {
        ...example.products,
        cadence: { ...example.products.cadence!, terms: { amounts: { usd: 3000 }, payments: 1, holdDays: 60 } },
      },
    })
    const id = await addPartner("sarah")
    await env.DB.prepare("INSERT INTO partner_amounts VALUES (?, 'cadence', 'usd', 4500, 'x')").bind(id).run()
    expect(await invoice("in_2", "2026-02-15T10:00:00.000Z")).toBe("recorded")
    expect(await commission("in_2")).toMatchObject({ rate_bps: 0, fixed_cents: 4500, window_payments: 1 })
    await env.DB.prepare("UPDATE commissions SET state = 'payable'").run()
    await recordPayout(workerEnv, id, "usd", "PP-1", "admin@x")
    expect(await invoice("in_1", "2026-01-15T10:00:00.000Z")).toBe("recorded")
    expect(await commission("in_2")).toMatchObject({ state: "paid", reversed_reason: "outside_window" })
    expect(await commission("in_2:adj:1")).toMatchObject({ amount_cents: -4500, state: "payable" })
    expect(await commission("in_1")).toMatchObject({ state: "held", amount_cents: 4500 })
    expect(await invoice("in_3", "2026-03-15T10:00:00.000Z")).toBe("outside_window")
    expect(await invoice("in_2", "2026-02-15T10:00:00.000Z")).toBe("duplicate")
  })
})

describe("the sweep on D1", () => {
  it("makes only past-hold rows payable", async () => {
    const id = await addPartner("sarah")
    await insertCommission({ id: "pi_due", partner_id: id, payable_at: isoIn(-1) })
    await insertCommission({ id: "pi_later", partner_id: id, payable_at: isoIn(1) })
    expect(await sweep(workerEnv)).toBe(1)
    expect((await commission("pi_due"))!.state).toBe("payable")
    expect((await commission("pi_later"))!.state).toBe("held")
  })
})
