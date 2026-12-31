/** Runs the statements in docs/deleting.md, which people paste into their live database. */
import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import { createD1 } from "./helpers/d1"

const [application, former] = [
  ...readFileSync(new URL("../docs/deleting.md", import.meta.url), "utf8").matchAll(/```sql\n([\s\S]*?)```/g),
].map((m) => m[1]!)

function setup(status: string, approvedAt: string | null) {
  const { raw } = createD1()
  raw.exec("PRAGMA foreign_keys = ON")
  const add = raw.prepare(
    `INSERT INTO partners (id, name, email, paypal_email, paypal_previous_email, notes, status, created_at, approved_at)
     VALUES (?, 'Sam', ?, 'sam-pay@example.com', 'sam-old@example.com', 'sam-notes', ?, '2026', ?)`,
  )
  add.run(12, "sam@example.com", status, approvedAt)
  add.run(13, "keep@example.com", status, approvedAt)
  for (const id of [12, 13]) {
    raw.exec(`INSERT INTO agreements VALUES (${id}, '1', 'https://x.example', 'then@example.com', '2026', 'application');
      INSERT INTO partner_rates VALUES (${id}, 'cadence', 1, '2026');
      INSERT INTO partner_amounts VALUES (${id}, 'cadence', 'usd', 1, '2026')`)
  }
  const n = (table: string, id = 12, key = "partner_id") =>
    (raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${key} = ${id}`).get() as { n: number }).n
  return { raw, n }
}

it("deletes an application that was never approved, and no other", () => {
  for (const status of ["pending", "disabled"]) {
    const { raw, n } = setup(status, null)
    raw.exec(application!)
    for (const table of ["agreements", "partner_rates", "partner_amounts"])
      expect([n(table), n(table, 13)]).toEqual([0, 1])
    expect([n("partners", 12, "id"), n("partners", 13, "id")]).toEqual([0, 1])
  }
})

it("leaves a partner who was ever approved alone when run on them by mistake", () => {
  const { raw, n } = setup("disabled", "2026")
  raw.exec(application!)
  expect([n("partners", 12, "id"), n("agreements"), n("partner_rates")]).toEqual([1, 1, 1])
})

it("removes a former partner's details and keeps the accounts", () => {
  const { raw, n } = setup("disabled", "2026")
  raw.exec(`INSERT INTO codes (code, partner_id, created_at, campaign) VALUES ('samx', 12, '2026', NULL),
      ('samx-a', 12, '2026', 'Sam news'), ('samx-b', 12, '2026', 'Campaign 2');
    INSERT INTO feed_tokens (token_hash, partner_id, created_at, revoked_at, label) VALUES ('t', 12, '1', '2', 'Sam laptop');
    INSERT INTO payouts (id, partner_id, amount_cents, currency, paypal_ref, paid_at, created_by) VALUES ('p1', 12, 5, 'usd', 'r', '2026', 'a');
    INSERT INTO payout_emails (payout_id, paypal, paypal_email, state) VALUES ('p1', 1, 'sam-pay@example.com', 'failed');
    INSERT INTO paypal_file_rows VALUES ('usd', 12, 'sam-pay@example.com', 5, '2026', 'p1');
    INSERT INTO login_links (token_hash, partner_id, created_at, expires_at, purpose, new_email) VALUES ('h', 12, '1', '2', 'email_change', 'sam-new@example.com');
    INSERT INTO notices (id, subject, body, created_at, created_by) VALUES ('n', 's', 'b', '2026', 'a');
    INSERT INTO notice_recipients (notice_id, partner_id, state, email) VALUES ('n', 12, 'sent', 'sam@example.com')`)
  raw.exec(former!)
  const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
  const left = tables.flatMap(({ name }) =>
    raw
      .prepare(`SELECT * FROM "${name}"`)
      .all()
      .filter((r) => (r as { id?: number }).id !== 13),
  )
  // The code itself stays: sales are credited by it.
  expect(JSON.stringify(left).replace(/samx(-[ab])?/g, "")).not.toMatch(/sam/i)
  expect([n("codes"), n("payouts"), n("agreements"), n("partners", 13, "id")]).toEqual([3, 1, 1, 1])
})

it("leaves an active partner alone", () => {
  const { raw } = setup("active", "2026")
  raw.exec(former!)
  raw.exec(application!)
  expect(raw.prepare("SELECT name, email FROM partners WHERE id = 12").get()).toEqual({
    name: "Sam",
    email: "sam@example.com",
  })
})
