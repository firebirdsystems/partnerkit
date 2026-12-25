import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { loginLinkEmail } from "../src/email"
import type { Env } from "../src/env"
import { sha256Hex } from "../src/tokens"
import {
  liveCode,
  monthStart,
  payoutsFor,
  productSummaries,
  referralDetail,
  referralsFor,
  revokeAccess,
  sendLoginLink,
  summaryFor,
  termsFor,
} from "../src/partner-data"
import { createD1 } from "./helpers/d1"
import { fakeEmail } from "./helpers/email"
import { insertCommission } from "./helpers/fixtures"
import { setTerms } from "./helpers/terms"

let db: ReturnType<typeof createD1>
let email: ReturnType<typeof fakeEmail>
let env: Env

const at = (d: number) => new Date(Date.UTC(2026, 0, d)).toISOString()

beforeEach(() => {
  db = createD1()
  email = fakeEmail()
  env = { DB: db, EMAIL: email, EMAIL_FROM: "partners@example.com" }
  db.raw.exec(`INSERT INTO partners (id, name, email, status, created_at) VALUES
    (1, 'Sarah', 's@example.com', 'active', '2026-01-01'), (2, 'Dan', 'd@example.com', 'active', '2026-01-01')`)
})
afterEach(() => vi.restoreAllMocks())

function payout(id: string, partnerId: number, paidAt: string, amount = 1000) {
  db.raw
    .prepare(
      "INSERT INTO payouts (id, partner_id, amount_cents, currency, paypal_ref, paid_at, created_by) VALUES (?, ?, ?, 'usd', ?, ?, 'admin')",
    )
    .run(id, partnerId, amount, `ref-${id}`, paidAt)
}

describe("termsFor", () => {
  it("returns the program's terms with the partner's own rate where set", async () => {
    db.raw.exec(
      "INSERT INTO partner_rates (partner_id, product, rate_bps, set_at) VALUES (1, 'harbor', 4000, '2026-01-01'), (2, 'cadence', 1000, '2026-01-01')",
    )
    expect(await termsFor(env, 1)).toEqual([
      { product: "cadence", rate_bps: 2000, amounts: null, months: 12, payments: null, hold_days: 60 },
      { product: "harbor", rate_bps: 4000, amounts: null, months: null, payments: null, hold_days: 60 },
    ])
  })
})

describe("productSummaries", () => {
  beforeEach(() => {
    insertCommission(db, { id: "pi_1", product: "harbor", amount_cents: 3000, state: "payable", customer_ref: "cus_1" })
    insertCommission(db, { id: "pi_2", product: "harbor", amount_cents: 500, currency: "eur", state: "held" })
  })

  it("gives a product with no rows a zero usd row", async () => {
    const result = await productSummaries(env, 1, at(1))
    const zero = { referrals: 0, paid_sales: 0, earned: 0, paid_out: 0 }
    expect(result[0]!.rows).toEqual([
      {
        product: "cadence",
        currency: "usd",
        lifetime: zero,
        month: zero,
        held: 0,
        payable: 0,
        renewals: { lifetime: 0, month: 0 },
      },
    ])
  })

  it("gives each product only its own rows", async () => {
    const result = await productSummaries(env, 1, at(1))
    expect(result.map((r) => r.terms.product)).toEqual(["cadence", "harbor"])
    expect(result[1]!.rows.map((r) => [r.product, r.currency, r.payable, r.held])).toEqual([
      ["harbor", "eur", 0, 500],
      ["harbor", "usd", 3000, 0],
    ])
  })
})

describe("renewals", () => {
  const sub = (id: string, d: number, over: Record<string, string | number | null> = {}) =>
    insertCommission(db, {
      id,
      product: "cadence",
      customer_ref: "cus_1",
      basis_cents: 5000,
      rate_bps: 2000,
      earned_cents: 1000,
      amount_cents: 1000,
      paid_at: at(d),
      state: "payable",
      ...over,
    })
  const renewals = async (since = at(1)) => (await summaryFor(env, 1, since))[0]!.renewals

  it("counts a customer's payments after their first, and not the first", async () => {
    sub("in_1", 2)
    sub("in_2", 12)
    sub("in_3", 22)
    sub("in_9", 5, { customer_ref: "cus_2" })
    const [row] = await summaryFor(env, 1, at(10))
    expect(row!.lifetime.earned).toBe(4000)
    expect(row!.renewals).toEqual({ lifetime: 2000, month: 2000 })
    // What is left came from new customers: none of it this month.
    expect(row!.month.earned - row!.renewals.month).toBe(0)
  })

  it("keeps an invoice's several payments together", async () => {
    sub("in_1", 2, { amount_cents: 600 })
    sub("in_1:pay:2", 2, { amount_cents: 400 })
    sub("in_2", 12)
    expect(await renewals()).toEqual({ lifetime: 1000, month: 1000 })
  })

  it("counts from the first sale that wasn't reversed, and leaves out a reversed renewal", async () => {
    sub("in_1", 2, { state: "reversed", reversed_reason: "refund", amount_cents: 0 })
    sub("in_2", 12)
    sub("in_3", 22)
    sub("in_4", 23, { state: "reversed", reversed_reason: "refund", amount_cents: 0 })
    expect(await renewals()).toEqual({ lifetime: 1000, month: 1000 })
  })

  it("puts a clawback with the payment it took from, whenever it was made", async () => {
    sub("in_1", 2, { state: "paid" })
    sub("in_2", 12, { state: "paid" })
    // The first payment's refund came after the renewal, and the renewal's the month after.
    sub("in_1:adj:1", 20, { parent_id: "in_1", plan: "Refund", amount_cents: -400, earned_cents: -400 })
    sub("in_2:adj:1", 40, { parent_id: "in_2", plan: "Refund", amount_cents: -300, earned_cents: -300 })
    expect(await renewals(at(32))).toEqual({ lifetime: 700, month: -300 })
    const [row] = await summaryFor(env, 1, at(32))
    expect(row!.lifetime.earned - row!.renewals.lifetime).toBe(600)
  })

  it("counts one of two sales paid in the same second as the first, and the other as a renewal", async () => {
    sub("in_1", 2)
    sub("in_2", 2, { amount_cents: 300, earned_cents: 300 })
    expect(await renewals()).toEqual({ lifetime: 300, month: 300 })
  })

  it("keeps a clawback with its part of an invoice that several payments settled", async () => {
    sub("in_1", 2)
    sub("in_2", 12, { state: "paid", amount_cents: 600, earned_cents: 600 })
    sub("in_2:pay:2", 12, { state: "paid", amount_cents: 400, earned_cents: 400 })
    sub("in_2:pay:2:adj:1", 14, { parent_id: "in_2:pay:2", plan: "Refund", amount_cents: -100, earned_cents: -100 })
    expect(await renewals()).toEqual({ lifetime: 900, month: 900 })
    expect((await summaryFor(env, 1, at(1)))[0]!.lifetime).toMatchObject({ referrals: 1, paid_sales: 2, earned: 1900 })
  })

  it("still tells a first payment from a renewal when every payment was clawed back", async () => {
    sub("in_1", 2, { state: "paid" })
    sub("in_2", 12, { state: "paid" })
    sub("in_1:adj:1", 40, { parent_id: "in_1", plan: "Refund", amount_cents: -1000, earned_cents: -1000 })
    sub("in_2:adj:1", 40, { parent_id: "in_2", plan: "Refund", amount_cents: -1000, earned_cents: -1000 })
    const [row] = await summaryFor(env, 1, at(32))
    expect(row!.lifetime.earned).toBe(0)
    expect(row!.month.earned).toBe(-2000)
    expect(row!.renewals).toEqual({ lifetime: 0, month: -1000 })
  })

  it("doesn't take a sale reversed before it earned for the first, even once the next is clawed back", async () => {
    sub("in_1", 2, { state: "reversed", reversed_reason: "refund", amount_cents: 0 })
    sub("in_2", 12, { state: "paid" })
    expect(await renewals()).toEqual({ lifetime: 0, month: 0 })
    sub("in_2:adj:1", 40, { parent_id: "in_2", plan: "Refund", amount_cents: -1000, earned_cents: -1000 })
    expect(await renewals(at(32))).toEqual({ lifetime: 0, month: 0 })
  })

  it("doesn't take a reversed sale for the first because a payout difference hangs off it", async () => {
    sub("in_1", 2, { state: "reversed", reversed_reason: "refund", amount_cents: 0 })
    sub("in_1:adj:1", 5, { parent_id: "in_1", plan: "Payout difference", state: "paid", amount_cents: 500 })
    sub("in_1:adj:2", 5, { parent_id: "in_1", plan: "Payout difference", amount_cents: -500 })
    sub("in_2", 12)
    const [row] = await summaryFor(env, 1, at(1))
    expect(row!.lifetime).toMatchObject({ referrals: 1, earned: 1000 })
    expect(row!.renewals).toEqual({ lifetime: 0, month: 0 })
  })

  it("keeps a renewal one when the first payment is clawed back later", async () => {
    sub("in_1", 2, { state: "paid" })
    sub("in_2", 12, { state: "paid" })
    const before = await renewals()
    sub("in_1:adj:1", 40, { parent_id: "in_1", plan: "Refund", amount_cents: -1000, earned_cents: -1000 })
    expect(before).toEqual({ lifetime: 1000, month: 1000 })
    expect(await renewals(at(32))).toEqual({ lifetime: 1000, month: 0 })
  })

  it("counts each product and currency by itself, as referrals are", async () => {
    sub("in_1", 2)
    sub("in_2", 12, { currency: "eur" })
    sub("pi_1", 13, { product: "harbor" })
    expect((await summaryFor(env, 1, at(1))).map((r) => r.renewals.lifetime)).toEqual([0, 0, 0])
  })

  it("treats a sale with no customer as new", async () => {
    sub("in_1", 2, { customer_ref: null })
    sub("in_2", 12, { customer_ref: null })
    expect(await renewals()).toEqual({ lifetime: 0, month: 0 })
  })

  it("leaves out self-referrals and other partners", async () => {
    sub("in_1", 2)
    sub("in_2", 12, { state: "reversed", reversed_reason: "self_referral" })
    sub("in_3", 13, { partner_id: 2, customer_ref: "cus_1" })
    expect(await renewals()).toEqual({ lifetime: 0, month: 0 })
  })
})

describe("referralDetail", () => {
  const publicId = (id: string) =>
    `c_${(db.raw.prepare("SELECT public_id FROM commissions WHERE id = ?").get(id) as { public_id: string }).public_id}`

  beforeEach(() => {
    payout("po_1", 1, at(20), 3000)
    insertCommission(db, {
      id: "pi_1",
      customer_ref: "cus_1",
      charge_id: "ch_1",
      charged_cents: 12000,
      window_months: 12,
      state: "paid",
      payout_id: "po_1",
      paid_at: at(2),
    })
    insertCommission(db, {
      id: "pi_1:adj:2",
      parent_id: "pi_1",
      plan: "Reinstated",
      amount_cents: 500,
      paid_at: at(25),
    })
    insertCommission(db, { id: "pi_1:adj:1", parent_id: "pi_1", plan: "Refund", amount_cents: -1500, paid_at: at(22) })
    insertCommission(db, { id: "pi_2", paid_at: at(3) })
  })

  it("gives how the sale was worked out, and its adjustments oldest first", async () => {
    const detail = await referralDetail(env, 1, publicId("pi_1"))
    expect(detail).toMatchObject({
      id: publicId("pi_1"),
      basis_cents: 10000,
      rate_bps: 3000,
      earned_cents: 3000,
      amount_cents: 3000,
      window_months: 12,
      state: "paid",
      payout_id: "po_1",
      payout_at: at(20),
    })
    expect(detail!.adjustments.map((a) => [a.plan, a.amount_cents])).toEqual([
      ["Refund", -1500],
      ["Reinstated", 500],
    ])
  })

  it("gives the sale when asked for one of its adjustments", async () => {
    const detail = await referralDetail(env, 1, publicId("pi_1:adj:1"))
    expect(detail!.id).toBe(publicId("pi_1"))
    expect(detail!.adjustments).toHaveLength(2)
  })

  it("carries no customer, charge or internal id", async () => {
    const text = JSON.stringify(await referralDetail(env, 1, publicId("pi_1")))
    expect(text).not.toMatch(/cus_1|ch_1|pi_1|12000/)
  })

  it("is null for another partner's sale, and for an id there is none of", async () => {
    expect(await referralDetail(env, 2, publicId("pi_1"))).toBeNull()
    expect(await referralDetail(env, 1, "c_0000000000000000")).toBeNull()
    expect(await referralDetail(env, 1, "pi_1")).toBeNull()
  })

  it("has no payout time or adjustments for a sale without them", async () => {
    expect(await referralDetail(env, 1, publicId("pi_2"))).toMatchObject({ payout_at: null, adjustments: [] })
  })
})

describe("monthStart", () => {
  it("is the first instant of the UTC month", () => {
    expect(monthStart(new Date("2026-03-31T23:59:59.999Z"))).toBe("2026-03-01T00:00:00.000Z")
    expect(monthStart(new Date("2026-01-01T00:00:00.000Z"))).toBe("2026-01-01T00:00:00.000Z")
  })
})

describe("referralsFor", () => {
  beforeEach(() => {
    payout("po_1", 1, at(20))
    for (let d = 1; d <= 4; d++) {
      insertCommission(db, {
        id: `pi_${d}`,
        paid_at: at(d),
        updated_at: at(10 + d),
        payout_id: d <= 2 ? "po_1" : null,
        state: d <= 2 ? "paid" : "held",
      })
    }
    insertCommission(db, { id: "pi_x", partner_id: 2, paid_at: at(3) })
  })
  const paidAts = (rows: { paid_at: string }[]) => rows.map((r) => r.paid_at)

  it("lists the partner's rows newest first", async () => {
    expect(paidAts(await referralsFor(env, 1))).toEqual([at(4), at(3), at(2), at(1)])
  })

  it("filters by paid range", async () => {
    expect(paidAts(await referralsFor(env, 1, { from: at(2) }))).toEqual([at(4), at(3), at(2)])
    expect(paidAts(await referralsFor(env, 1, { to: at(3) }))).toEqual([at(2), at(1)])
    expect(paidAts(await referralsFor(env, 1, { from: at(2), to: at(4) }))).toEqual([at(3), at(2)])
  })

  it("filters by change time", async () => {
    expect(paidAts(await referralsFor(env, 1, { since: at(13) }))).toEqual([at(4), at(3)])
  })

  it("filters by payout", async () => {
    expect(paidAts(await referralsFor(env, 1, { payoutId: "po_1" }))).toEqual([at(2), at(1)])
  })

  it("limits the number of rows", async () => {
    expect(paidAts(await referralsFor(env, 1, { limit: 2 }))).toEqual([at(4), at(3)])
  })

  it("continues after a keyset cursor", async () => {
    const [newest] = await referralsFor(env, 1, { limit: 1 })
    expect(paidAts(await referralsFor(env, 1, { after: { paid_at: newest!.paid_at, id: newest!.id } }))).toEqual([
      at(3),
      at(2),
      at(1),
    ])
  })
})

describe("payoutsFor", () => {
  beforeEach(() => {
    payout("po_1", 1, at(5))
    payout("po_2", 1, at(10))
    payout("po_3", 1, at(15))
    payout("po_x", 2, at(10))
    insertCommission(db, { id: "pi_1", payout_id: "po_2", state: "paid" })
    insertCommission(db, { id: "pi_2", payout_id: "po_2", state: "paid" })
  })
  const ids = (rows: { id: string }[]) => rows.map((r) => r.id)

  it("lists the partner's payouts newest first with commission counts", async () => {
    const rows = await payoutsFor(env, 1)
    expect(ids(rows)).toEqual(["po_3", "po_2", "po_1"])
    expect(rows[1]).toEqual({
      id: "po_2",
      paid_at: at(10),
      amount_cents: 1000,
      currency: "usd",
      paypal_ref: "ref-po_2",
      commissions: 2,
    })
    expect(rows[0]!.commissions).toBe(0)
  })

  it("filters by paid range", async () => {
    expect(ids(await payoutsFor(env, 1, { from: at(10) }))).toEqual(["po_3", "po_2"])
    expect(ids(await payoutsFor(env, 1, { to: at(10) }))).toEqual(["po_1"])
    expect(ids(await payoutsFor(env, 1, { from: at(5), to: at(15) }))).toEqual(["po_2", "po_1"])
  })
})

describe("liveCode", () => {
  it("returns the partner's enabled code, or null", async () => {
    expect(await liveCode(env, 1)).toBeNull()
    db.raw.exec(`INSERT INTO codes (code, partner_id, created_at, disabled_at) VALUES
      ('old1', 1, '2026-01-01', '2026-01-02'), ('sarah', 1, '2026-01-02', NULL)`)
    expect(await liveCode(env, 1)).toBe("sarah")
    expect(await liveCode(env, 2)).toBeNull()
  })
})

describe("revokeAccess", () => {
  beforeEach(() => {
    db.raw
      .exec(`INSERT INTO sessions (token_hash, partner_id, created_at, expires_at) VALUES ('s1', 1, 'x', 'y'), ('s2', 2, 'x', 'y');
      INSERT INTO login_links (token_hash, partner_id, created_at, expires_at) VALUES ('l1', 1, 'x', 'y'), ('l2', 1, 'x', 'y'), ('l3', 2, 'x', 'y');
      INSERT INTO feed_tokens (token_hash, partner_id, created_at) VALUES ('f1', 1, 'x'), ('f2', 2, 'x');`)
  })
  const left = (table: string) =>
    db.raw
      .prepare(`SELECT token_hash FROM ${table} ORDER BY token_hash`)
      .all()
      .map((r: any) => r.token_hash)
  const revoked = () => db.raw.prepare("SELECT token_hash, revoked_at FROM feed_tokens ORDER BY token_hash").all()

  it("ends the partner's sessions and links, except a link to keep", async () => {
    await db.batch(revokeAccess(db, 1, { keepLink: "l2" }))
    expect(left("sessions")).toEqual(["s2"])
    expect(left("login_links")).toEqual(["l2", "l3"])
    await db.batch(revokeAccess(db, 1, {}))
    expect(left("login_links")).toEqual(["l3"])
  })

  it("revokes the feed token only when asked", async () => {
    await db.batch(revokeAccess(db, 1, { keepLink: "l2" }))
    expect(revoked()).toEqual([
      { token_hash: "f1", revoked_at: null },
      { token_hash: "f2", revoked_at: null },
    ])
    await db.batch(revokeAccess(db, 1, { feedAt: "2026-02-01" }))
    expect(revoked()).toEqual([
      { token_hash: "f1", revoked_at: "2026-02-01" },
      { token_hash: "f2", revoked_at: null },
    ])
  })

  it("does nothing with onlyIfSpent unless that session spent the link", async () => {
    await db.batch(revokeAccess(db, 1, { keepLink: "l1", feedAt: "t", onlyIfSpent: { link: "l1", by: "s9" } }))
    expect(left("sessions")).toEqual(["s1", "s2"])
    expect(left("login_links")).toEqual(["l1", "l2", "l3"])
    db.raw.exec("UPDATE login_links SET spent_by = 's9' WHERE token_hash = 'l1'")
    await db.batch(revokeAccess(db, 1, { keepLink: "l1", feedAt: "t", onlyIfSpent: { link: "l1", by: "s9" } }))
    expect(left("sessions")).toEqual(["s2"])
    expect(left("login_links")).toEqual(["l1", "l3"])
    expect(revoked()[0]).toEqual({ token_hash: "f1", revoked_at: "t" })
  })
})

describe("sendLoginLink", () => {
  const ORIGIN = "https://p.example"
  const SARAH = { id: 1, email: "s@example.com", session: null }
  const send = (owner: { id: number; email: string; session: string | null }) =>
    sendLoginLink(env, owner, ORIGIN, 60_000, { purpose: "sign_in" }, (l) => loginLinkEmail(owner.email, "S", l))
  const links = () =>
    db.raw
      .prepare("SELECT token_hash, partner_id, purpose, new_email, created_at, expires_at FROM login_links")
      .all() as any[]

  it("stores the link's hash and emails the link", async () => {
    const before = Date.now()
    const r = await sendLoginLink(env, SARAH, ORIGIN, 15 * 60_000, { purpose: "sign_in" }, (l) =>
      loginLinkEmail("s@example.com", "Sarah", l),
    )
    expect(r?.sent).toBe(true)
    const link = email.links()[0]!
    expect(link.startsWith(`${ORIGIN}/portal/login/`)).toBe(true)
    expect(await sha256Hex(link.split("/").pop()!)).toBe(r!.hash)
    const [row] = links()
    expect(row).toMatchObject({ token_hash: r!.hash, partner_id: 1, purpose: "sign_in", new_email: null })
    expect(Date.parse(row.expires_at) - Date.parse(row.created_at)).toBe(15 * 60_000)
    expect(Date.parse(row.created_at)).toBeGreaterThanOrEqual(before)
  })

  it("records the new address on an email-change link", async () => {
    await sendLoginLink(env, SARAH, ORIGIN, 1000, { purpose: "email_change", newEmail: "new@example.com" }, (l) =>
      loginLinkEmail("new@example.com", "S", l),
    )
    expect(links()[0]).toMatchObject({ purpose: "email_change", new_email: "new@example.com" })
  })

  it("sends no new link while a recent one of the same purpose is unused", async () => {
    const make = (purpose: "sign_in" | "welcome", owner = SARAH) =>
      sendLoginLink(env, owner, ORIGIN, 60_000, { purpose }, (l) => loginLinkEmail("s@example.com", "S", l), {
        unlessUnusedWithinMs: 60_000,
      })
    expect(await make("sign_in")).not.toBeNull()
    expect(await make("sign_in")).toBeNull()
    expect(await make("welcome")).not.toBeNull()
    expect(await make("sign_in", { id: 2, email: "d@example.com", session: null })).not.toBeNull()
    expect(email.sent).toHaveLength(3)
  })

  it("always sends without unlessUnusedWithinMs", async () => {
    const make = () =>
      sendLoginLink(env, SARAH, ORIGIN, 60_000, { purpose: "sign_in" }, (l) => loginLinkEmail("s@example.com", "S", l))
    expect(await make()).not.toBeNull()
    expect(await make()).not.toBeNull()
    expect(email.sent).toHaveLength(2)
  })

  it("makes no link for an email the partner no longer signs in with", async () => {
    db.raw.exec("UPDATE partners SET email = 'new@example.com' WHERE id = 1")
    expect(await send(SARAH)).toBeNull()
    expect(links()).toHaveLength(0)
    expect(email.sent).toHaveLength(0)
  })

  it("makes no link for a partner who is no longer active", async () => {
    db.raw.exec("UPDATE partners SET status = 'disabled' WHERE id = 1")
    expect(await send(SARAH)).toBeNull()
    expect(links()).toHaveLength(0)
  })

  it("makes a link for a session only while that session is live", async () => {
    const session = (hash: string, partnerId: number, expires: string) =>
      db.raw
        .prepare("INSERT INTO sessions (token_hash, partner_id, created_at, expires_at) VALUES (?, ?, '2026-01-01', ?)")
        .run(hash, partnerId, expires)
    session("live", 1, "2999-01-01T00:00:00.000Z")
    session("expired", 1, "2000-01-01T00:00:00.000Z")
    session("dans", 2, "2999-01-01T00:00:00.000Z")
    for (const gone of ["ended", "expired", "dans"]) expect(await send({ ...SARAH, session: gone })).toBeNull()
    expect(links()).toHaveLength(0)
    expect(await send({ ...SARAH, session: "live" })).not.toBeNull()
  })

  it("checks the session on an email-change link too", async () => {
    const change = (session: string) =>
      sendLoginLink(
        env,
        { ...SARAH, session },
        ORIGIN,
        1000,
        { purpose: "email_change", newEmail: "n@example.com" },
        (l) => loginLinkEmail("n@example.com", "S", l),
      )
    expect(await change("ended")).toBeNull()
    expect(links()).toHaveLength(0)
  })

  it("makes no link for a session whose partner is disabled", async () => {
    db.raw.exec(`INSERT INTO sessions (token_hash, partner_id, created_at, expires_at)
      VALUES ('live', 1, '2026-01-01', '2999-01-01T00:00:00.000Z'); UPDATE partners SET status = 'disabled' WHERE id = 1`)
    expect(await send({ ...SARAH, session: "live" })).toBeNull()
  })

  it("deletes a link it couldn't send", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    env.EMAIL = undefined
    const r = await sendLoginLink(env, SARAH, ORIGIN, 60_000, { purpose: "sign_in" }, (l) =>
      loginLinkEmail("s@example.com", "S", l),
    )
    expect(r).toEqual({ sent: false, hash: expect.any(String) })
    expect(links()).toHaveLength(0)
  })
})

describe("termsFor, with terms beyond a rate for some months", () => {
  it("gives a partner's own amount in its currency, and leaves their own rate aside", async () => {
    setTerms("cadence", { amounts: { usd: 1500, eur: 1400 }, payments: 1, holdDays: 30 })
    db.raw.exec(`INSERT INTO partner_amounts VALUES (1, 'cadence', 'eur', 2000, 'x'), (1, 'cadence', 'gbp', 5, 'x'),
        (1, 'harbor', 'usd', 7, 'x'), (2, 'cadence', 'usd', 9900, 'x');
      INSERT INTO partner_rates VALUES (1, 'cadence', 5000, 'x')`)
    expect(await termsFor(env, 1)).toEqual([
      { product: "cadence", rate_bps: 0, amounts: { usd: 1500, eur: 2000 }, months: null, payments: 1, hold_days: 30 },
      { product: "harbor", rate_bps: 3000, amounts: null, months: null, payments: null, hold_days: 60 },
    ])
  })
})
