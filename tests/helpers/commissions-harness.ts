/** Shared setup for the commissions-*.test.ts files: a fresh ledger with one active partner. */
import { afterEach, beforeEach, vi } from "vitest"
import type { Sale } from "../../src/commissions"
import type { Env } from "../../src/env"
import { DAY_MS } from "../../src/time"
import { createD1 } from "./d1"
import { addPartner, rowById } from "./ledger"

export const T0 = "2026-01-15T10:00:00.000Z"
export const at = (iso: string, days: number) => new Date(Date.parse(iso) + days * DAY_MS).toISOString()

export interface LedgerContext {
  db: ReturnType<typeof createD1>
  env: Env
  /** The id of the partner who owns the code "sarah". */
  partner: number
  row: (id: string) => Record<string, any>
}

/** Registers the per-test setup and returns a context filled in before each test. */
export function setupLedger(): LedgerContext {
  const ctx = {} as LedgerContext
  ctx.row = (id) => rowById(ctx.db, id)!

  beforeEach(() => {
    ctx.db = createD1()
    ctx.env = { DB: ctx.db }
    ctx.partner = addPartner(ctx.db, "sarah")
    vi.spyOn(console, "warn").mockImplementation(() => {})
  })
  afterEach(() => vi.restoreAllMocks())

  return ctx
}

/** A one-time Harbor sale under the code "sarah". */
export function sale(over: Partial<Sale> = {}): Sale {
  return {
    id: "pi_1",
    product: "harbor",
    code: "sarah",
    plan: "License",
    customerRef: "cus_1",
    chargeId: null,
    paymentIntent: "pi_1",
    basisCents: 10000,
    chargedCents: over.basisCents ?? 10000,
    currency: "usd",
    paidAt: T0,
    windowAt: T0,
    customerEmail: "buyer@example.com",
    ...over,
  }
}

/** A Cadence subscription payment, paid at `windowAt`. */
export const sub = (id: string, windowAt: string, over: Partial<Sale> = {}) =>
  sale({
    id,
    product: "cadence",
    plan: "Family",
    paymentIntent: `pi_${id}`,
    paidAt: windowAt,
    windowAt,
    basisCents: 1000,
    ...over,
  })
