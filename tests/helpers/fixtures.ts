import type { DatabaseSync } from "node:sqlite"

/** Inserts a commission row with defaults, so a test names only what it cares about. */
export function insertCommission(db: { raw: DatabaseSync }, row: Record<string, string | number | null> = {}) {
  const stamp = new Date().toISOString()
  const full: Record<string, string | number | null> = {
    id: "pi_1",
    product: "harbor",
    partner_id: 1,
    code: "sarah",
    plan: "License",
    payment_intent: null,
    basis_cents: 10000,
    rate_bps: 3000,
    currency: "usd",
    earned_cents: 3000,
    amount_cents: 3000,
    paid_at: stamp,
    window_at: stamp,
    payable_at: stamp,
    state: "held",
    created_at: stamp,
    updated_at: stamp,
    ...row,
  }
  const cols = Object.keys(full)
  db.raw
    .prepare(`INSERT INTO commissions (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
    .run(...Object.values(full))
}

/** Records that the whole payment for an inserted sale was refunded, and leaves its commission rows alone. */
export function refundCharge(db: { raw: DatabaseSync }, sale: string) {
  db.raw.prepare("UPDATE commissions SET payment_intent = ?1 WHERE id = ?1").run(sale)
  db.raw
    .prepare(
      "INSERT INTO charges (id, payment_intent, amount, amount_refunded, refunded_at, updated_at) VALUES (?, ?, 1, 1, 1, 'x')",
    )
    .run(`ch_${sale}`, sale)
}
