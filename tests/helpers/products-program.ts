/**
 * Product configs for tests/products-*.test.ts, and the setup for a program
 * where two products of each sale kind share the Stripe account "main".
 */
import { afterEach, beforeEach, vi } from "vitest"
import { configure, program, type ProductConfig, type ProgramConfig } from "../../src/config"
import type { Env } from "../../src/env"
import { createD1 } from "./d1"
import { addPartner } from "./ledger"
import { deliver, event } from "./stripe"
import { T0 } from "./stripe-clock"

export const WIDGET: ProductConfig = {
  name: "Widget",
  url: "https://widget.example/",
  blurb: "A widget:",
  sale: "one_time",
  terms: { rateBps: 1000, months: null, holdDays: 14 },
}
export const CLUB: ProductConfig = {
  name: "Club",
  url: "https://club.example/",
  blurb: "Join the club:",
  sale: "subscription",
  terms: { rateBps: 1500, months: null, holdDays: 30 },
}
export const acme = (products: Record<string, ProductConfig>): ProgramConfig => ({
  company: "Acme",
  site: "https://acme.example",
  products,
})

export const SHARED_CLUB: ProductConfig = { ...CLUB, stripeAccount: "main" }
export const GYM: ProductConfig = {
  ...CLUB,
  name: "Gym",
  terms: { rateBps: 2500, months: null, holdDays: 30 },
  stripeAccount: "main",
}
export const SHARED_WIDGET: ProductConfig = { ...WIDGET, stripeAccount: "main" }
export const GADGET: ProductConfig = { ...WIDGET, name: "Gadget", item: "gadget", stripeAccount: "main" }

const EXAMPLE = program()

export let db: ReturnType<typeof createD1>
export let env: Env

/**
 * Before each test: club, gym, widget and gadget all on "main", the partner
 * "sarah", and a fetch that fails unless the test calls stripeHas. Afterwards
 * the example program is configured again for the other test files.
 */
export function useSharedAccount() {
  beforeEach(() => {
    db = createD1()
    vi.spyOn(console, "log").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
    configure(acme({ club: SHARED_CLUB, gym: GYM, widget: SHARED_WIDGET, gadget: GADGET }))
    env = {
      DB: db,
      STRIPE_WEBHOOK_SECRET_CLUB: "whsec_club",
      STRIPE_WEBHOOK_SECRET_GYM: "whsec_gym",
      STRIPE_WEBHOOK_SECRET_WIDGET: "whsec_widget",
      STRIPE_WEBHOOK_SECRET_GADGET: "whsec_gadget",
    }
    addPartner(db, "sarah")
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no Stripe call is needed"))
  })
  afterEach(() => {
    configure(EXAMPLE)
    vi.restoreAllMocks()
  })
}

/** An invoice whose subscription the checkout stamped for `product`, or for none when null. */
export const invoice = (id: string, product: string | null, over: Record<string, unknown> = {}) => ({
  id,
  amount_paid: 2000,
  total: 2000,
  total_excluding_tax: 2000,
  currency: "usd",
  customer: `cus_${id}`,
  status_transitions: { paid_at: T0 },
  parent: {
    subscription_details: {
      metadata: { referral_code: "sarah", ...(product === null ? {} : { referral_product: product }) },
    },
  },
  lines: { data: [{ amount: 2000, description: "1 × Plan (at $20.00 / month)", period: { start: T0 } }] },
  charge: null,
  payment_intent: `pi_${id}`,
  ...over,
})

/** A paid checkout session stamped for `product`, or for none when null. */
export const session = (product: string | null, over: Record<string, unknown> = {}) => ({
  id: "cs_1",
  payment_status: "paid",
  payment_intent: "pi_1",
  client_reference_id: "sarah",
  amount_total: 5000,
  currency: "usd",
  customer: "cus_w",
  total_details: { amount_tax: 0 },
  metadata: product === null ? {} : { referral_product: product },
  ...over,
})

export const paidInvoice = (product: string, inv: Record<string, unknown>) =>
  deliver(env, product, event("invoice.paid", inv, T0), `whsec_${product}`)
export const completed = (product: string, s: Record<string, unknown>) =>
  deliver(env, product, event("checkout.session.completed", s, T0), `whsec_${product}`)
export const warnings = () => vi.mocked(console.warn).mock.calls.map((c) => c[0])

/** Sets every product's API key and has Stripe answer any lookup with this metadata. */
export const stripeHas = (metadata: unknown, status = 200) => {
  env.STRIPE_KEY_CLUB = "rk_club"
  env.STRIPE_KEY_GYM = "rk_gym"
  env.STRIPE_KEY_WIDGET = "rk_widget"
  env.STRIPE_KEY_GADGET = "rk_gadget"
  return vi
    .mocked(fetch)
    .mockReset()
    .mockImplementation(async () => new Response(JSON.stringify({ id: "x", metadata }), { status }))
}
