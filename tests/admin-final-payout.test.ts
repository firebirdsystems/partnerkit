/** The last balance of a partner who has left has no minimum. */
import { describe, expect, it, vi } from "vitest"
import { sendSummary } from "../src/summary"
import { location, rowsAfter, setupAdmin } from "./helpers/admin-harness"
import { insertCommission } from "./helpers/fixtures"

const t = setupAdmin()
const MARK = "<h1>Payable balances</h1>"

function left(cents: number, status = "disabled") {
  const id = t.partner({ paypal_email: "pp@example.com", status })
  insertCommission(t.db, { id: "c1", partner_id: id, state: "payable", amount_cents: cents })
  return id
}
const pay = (id: number, cents: number) =>
  t.post("/admin/payouts", {
    partner_id: String(id),
    paypal_email: "pp@example.com",
    currency: "usd",
    amount_cents: String(cents),
    paypal_ref: "TX1",
  })
const payouts = () => t.db.raw.prepare("SELECT amount_cents FROM payouts").all()

describe("a final payout", () => {
  it("is offered under the minimum, by hand and not in a file, and recorded", async () => {
    const id = left(700)
    const { html } = await t.get("/admin/payouts")
    const [row] = rowsAfter(html, MARK)
    expect(row[4]).toContain("Record payout")
    expect(row[4]).toContain("final payout, under the minimum; pay by hand")
    expect(html).not.toContain("Make the USD file")
    expect(location(await pay(id, 700)).msg).toContain("Recorded $7.00")
    expect(payouts()).toEqual([{ amount_cents: 700 }])
  })

  it("waits until nothing is held in that currency", async () => {
    const id = left(700)
    insertCommission(t.db, { id: "c2", partner_id: id, state: "held", amount_cents: 300 })
    const [row] = rowsAfter((await t.get("/admin/payouts")).html, MARK)
    expect(row[4]).toBe(`<span class="muted">below $25.00; can be paid once nothing of theirs is held</span>`)
    const { err } = location(await pay(id, 700))
    expect(err).toContain("below the minimum payout")
    expect(err).toContain("record it on the partner's page")
    t.db.raw.prepare("UPDATE commissions SET currency = 'eur' WHERE id = 'c2'").run()
    expect(location(await pay(id, 700)).msg).toContain("Recorded $7.00")
  })

  it("isn't for an active partner, nor a balance that is owed back", async () => {
    const id = left(700, "active")
    expect(location(await pay(id, 700)).err).toContain("below the minimum payout")
    t.db.raw.prepare("UPDATE partners SET status = 'disabled'").run()
    t.db.raw.prepare("UPDATE commissions SET amount_cents = -200").run()
    const [row] = rowsAfter((await t.get("/admin/payouts")).html, MARK)
    expect(row[4]).toContain("rolls over")
    await pay(id, -200)
    expect(payouts()).toEqual([])
  })

  it("is in the weekly email once, and again if it changes", async () => {
    t.env.ADMIN_EMAIL = "owner@works.example"
    left(700)
    const week = (n: number) => new Date(Date.now() + n * 7 * 86_400_000).toISOString()
    await sendSummary(t.env)
    expect(t.email.sent[0].text).toContain("- $7.00 to Sarah")
    await sendSummary(t.env, week(1))
    expect(t.email.sent).toHaveLength(1)
    t.db.raw.prepare("UPDATE commissions SET amount_cents = 600").run()
    await sendSummary(t.env, week(2))
    expect(t.email.sent[1].text).toContain("- $6.00 to Sarah")
    // Paid, and then another sale of the same size becomes payable.
    t.db.raw.prepare("UPDATE commissions SET state = 'paid'").run()
    insertCommission(t.db, {
      id: "c2",
      partner_id: 1,
      state: "payable",
      amount_cents: 600,
      updated_at: "2099-01-01T00:00:00.000Z",
    })
    await sendSummary(t.env, week(3))
    expect(t.email.sent[2].text).toContain("- $6.00 to Sarah")
  })

  it("is in the weekly email only once it can be paid", async () => {
    t.env.ADMIN_EMAIL = "owner@works.example"
    const id = left(700)
    const at = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString()
    t.db.raw.prepare("UPDATE partners SET paypal_changed_at = ?").run(at(0))
    await sendSummary(t.env)
    t.db.raw
      .prepare(
        "INSERT INTO paypal_file_rows (currency, partner_id, paypal_email, amount_cents, made_at) VALUES ('usd', ?, 'pp@example.com', 3000, ?)",
      )
      .run(id, at(0))
    await sendSummary(t.env, at(8))
    expect(t.email.sent).toEqual([])
    t.db.raw.prepare("DELETE FROM paypal_file_rows").run()
    await sendSummary(t.env, at(8))
    expect(t.email.sent[0].text).toContain("- $7.00 to Sarah")
  })

  it("is in the weekly email without a PayPal email, and again once there is one", async () => {
    t.env.ADMIN_EMAIL = "owner@works.example"
    left(700)
    const week = (n: number) => new Date(Date.now() + n * 7 * 86_400_000).toISOString()
    t.db.raw.prepare("UPDATE partners SET paypal_email = NULL").run()
    await sendSummary(t.env)
    expect(t.email.sent[0].text).toContain("- $7.00 to Sarah (no PayPal email yet)")
    await sendSummary(t.env, week(1))
    expect(t.email.sent).toHaveLength(1)
    t.db.raw.prepare("UPDATE partners SET paypal_email = 'pp@example.com'").run()
    await sendSummary(t.env, week(2))
    expect(t.email.sent[1].text).not.toContain("no PayPal email")
  })

  it("takes no more queries for many sales not recorded", async () => {
    t.env.ADMIN_EMAIL = "owner@works.example"
    const add = t.db.raw.prepare(
      "INSERT INTO unrecorded (product, sale, reason, code, seen_at) VALUES ('cadence', ?, 'No such code', ?, ?)",
    )
    for (let i = 0; i < 40; i++) add.run(`s${i}`, `code${i}`, new Date().toISOString())
    const prepare = vi.spyOn(t.db, "prepare")
    await sendSummary(t.env)
    expect(t.email.sent).toHaveLength(1)
    expect(prepare.mock.calls.length).toBeLessThan(15)
    expect(t.db.raw.prepare("SELECT COUNT(*) AS n FROM unrecorded_told").get()).toEqual({ n: 40 })
  })

  it("takes no more queries for many partners who have left", async () => {
    t.env.ADMIN_EMAIL = "owner@works.example"
    for (let i = 0; i < 40; i++) {
      const id = t.partner({ name: `P${i}`, email: `p${i}@example.com`, status: "disabled" })
      insertCommission(t.db, { id: `c${i}`, partner_id: id, state: "payable", amount_cents: 100 })
    }
    const prepare = vi.spyOn(t.db, "prepare")
    await sendSummary(t.env)
    expect(t.email.sent[0].text).toContain("and 30 more")
    expect(prepare.mock.calls.length).toBeLessThan(15)
  })
})
