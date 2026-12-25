/**
 * Setup for tests that deliver events through the Worker's webhook route and
 * check the ledger afterwards. Shared by tests/webhooks-*.test.ts.
 */
import { afterEach, beforeEach, vi } from "vitest"
import type { Env } from "../../src/env"
import { createD1 } from "./d1"
import { SECRETS } from "./stripe"

export let db: ReturnType<typeof createD1>
export let env: Env

/** Before each test: a fresh database with no partners, test events allowed, and a silenced console. */
export function useWorker() {
  beforeEach(() => {
    db = createD1()
    env = {
      DB: db,
      ALLOW_TEST_EVENTS: "1",
      STRIPE_WEBHOOK_SECRET_CADENCE: SECRETS.cadence,
      STRIPE_WEBHOOK_SECRET_HARBOR: SECRETS.harbor,
    }
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
  })
  afterEach(() => vi.restoreAllMocks())
}

export const rows = () =>
  db.raw.prepare("SELECT * FROM commissions ORDER BY created_at, id").all() as Record<string, any>[]
export const row = (id: string) =>
  db.raw.prepare("SELECT * FROM commissions WHERE id = ?").get(id) as Record<string, any>

export function hvSession(over: Record<string, unknown> = {}) {
  return {
    id: "cs_live_1",
    object: "checkout.session",
    payment_status: "paid",
    payment_intent: "pi_hv_1",
    client_reference_id: "SARAH",
    amount_total: 4320,
    currency: "usd",
    customer: null,
    total_details: { amount_tax: 320, amount_discount: 0 },
    customer_details: { email: "buyer@example.com" },
    ...over,
  }
}

export function cbInvoice(id: string, paidAt: number, over: Record<string, unknown> = {}) {
  return {
    id,
    object: "invoice",
    amount_paid: 1080,
    total_excluding_tax: 1000,
    currency: "usd",
    billing_reason: "subscription_cycle",
    customer: "cus_1",
    customer_email: "family@example.com",
    status_transitions: { paid_at: paidAt },
    parent: { subscription_details: { subscription: "sub_1", metadata: { referral_code: "sarah" } } },
    lines: { data: [{ description: "1 × Cadence Family (at $10.00 / month)", period: { start: paidAt } }] },
    charge: null,
    payment_intent: `pi_${id}`,
    ...over,
  }
}
