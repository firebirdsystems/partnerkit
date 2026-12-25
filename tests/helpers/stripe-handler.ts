/**
 * Setup for tests that post events straight to handleWebhook, without the
 * Worker around it. Shared by tests/stripe-*.test.ts.
 */
import { afterEach, beforeEach, vi } from "vitest"
import type { Env, Product } from "../../src/env"
import { createD1 } from "./d1"
import { addPartner, postRaw, rowById } from "./ledger"
import { T0 } from "./stripe-clock"

export const SECRETS: Record<Product, string> = { cadence: "whsec_cb_unit", harbor: "whsec_hv_unit" }

export let db: ReturnType<typeof createD1>
export let env: Env

/** Before each test: a fresh database with the partner "sarah", and a silenced console. */
export function useWebhookHandler() {
  beforeEach(() => {
    db = createD1()
    env = { DB: db, STRIPE_WEBHOOK_SECRET_CADENCE: SECRETS.cadence, STRIPE_WEBHOOK_SECRET_HARBOR: SECRETS.harbor }
    addPartner(db, "sarah")
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
  })
  afterEach(() => vi.restoreAllMocks())
}

let n = 0
export function evt(type: string, object: Record<string, unknown>, created = T0, extra: Record<string, unknown> = {}) {
  return { id: `evt_u${++n}`, type, created, livemode: true, data: { object }, ...extra }
}

export const send = (product: Product, e: object) =>
  postRaw(env, product, JSON.stringify(e), { secret: SECRETS[product] })

export const commission = (id: string) => rowById(db, id)!
export const charge = (id: string) => rowById(db, id, "charges")

export function hvSession(over: Record<string, unknown> = {}) {
  return {
    id: "cs_1",
    payment_status: "paid",
    payment_intent: "pi_hv",
    client_reference_id: "SARAH",
    amount_total: 4320,
    currency: "usd",
    customer: "cus_hv",
    total_details: { amount_tax: 320 },
    customer_details: { email: "buyer@example.com" },
    ...over,
  }
}

export function cbInvoice(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    amount_paid: 1080,
    total: 1080,
    total_excluding_tax: 1000,
    currency: "usd",
    billing_reason: "subscription_cycle",
    customer: "cus_cb",
    customer_email: "family@example.com",
    status_transitions: { paid_at: T0 },
    parent: { subscription_details: { metadata: { referral_code: "sarah" } } },
    lines: { data: [{ amount: 1080, description: "1 × Cadence Family (at $10.00 / month)", period: { start: T0 } }] },
    charge: null,
    payment_intent: `pi_${id}`,
    ...over,
  }
}
