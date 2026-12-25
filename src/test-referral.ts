/**
 * Test referrals: following a made-up partner's code from a link to a commission. The admin's Test
 * page (admin/test.ts) shows what the webhook and the code lookup note here.
 *
 * Nothing is written to the ledger. Noting never throws, so a test can't change what Stripe or a
 * product's site is answered.
 */

import type { Product, ProductConfig } from "./config"
import type { D1PreparedStatement } from "./d1"
import type { Env } from "./env"
import { DAY_MS, now } from "./time"

/** Long enough for a site that puts a signup between the link and the checkout. */
export const TEST_DAYS = 7
/** How many sales without the test's code a test keeps, newest first. */
export const MAX_UNCODED = 20

const TEST_CODE = /^test-[a-z0-9]{10}$/
/**
 * Whether a code has the shape of a test's, checked first to save a query. Partners can't be given
 * one, but may have one from before that rule, which startTest avoids.
 */
export const maybeTestCode = (code: string) => TEST_CODE.test(code)

/** The events a sale comes in, by kind of product. The first is the one every sale has. */
export const SALE_EVENTS: Record<ProductConfig["sale"], string[]> = {
  subscription: ["invoice.paid"],
  one_time: ["checkout.session.completed", "checkout.session.async_payment_succeeded"],
}

export type TestStep =
  /** A site asked who the code is. */
  | "asked"
  /** What our own visit to the link found. JSON: LinkCheck. */
  | "link"
  /** What the Stripe key can read. JSON: KeyCheck[]. */
  | "keys"
  /** A request whose Stripe signature didn't match, and none that did since. */
  | "signature"
  /** A test-mode event, which this deployment doesn't act on. */
  | "test_mode"
  /** A signed event. ref: 'sale' for one a sale comes in, or 'other'. detail: its type. */
  | "event"
  /** A sale without the test's code. ref: its Stripe id. detail: an Uncoded. */
  | "uncoded"
  /**
   * A sale with the test's code, as last delivered. ref: its Stripe id. JSON: SaleSeen, and `at` in
   * Unix seconds.
   */
  | "sale"
  /**
   * A sale with the test's code that another product's endpoint takes. ref: "<product>:<sale>".
   * detail: the sale.
   */
  | "taken"
  /** The promotion code a subscription started with. ref: the subscription. JSON: PromotionCredit. */
  | "promotion"

/** No code, something that is nobody's code, or the code of a test that has ended. */
export type Uncoded = "none" | "other" | "ended"

/** A partner's code, and the promotion code that named them. */
export interface PromotionCredit {
  code: string
  promotionCode: string
}

/** What came of a sale with the test's code. */
export type SaleSeen =
  /** Not this product's, and why. */
  | { state: "refused"; reason: string }
  /** Couldn't be handled, and why. Stripe sends it again. */
  | { state: "failed"; reason: string }
  /** Taken, but nothing was paid. */
  | { state: "free" }
  /** A partner's promotion code took priority over the link, so the test says nothing about the link. */
  | { state: "promotion"; promotionCode: string }
  /** Taken, and the commission worked out. */
  | { state: "worked"; worked: WorkedOut }

export interface TestRun {
  code: string
  product: Product
  started_at: string
  expires_at: string
  closed_at: string | null
}

export interface TestEvent {
  step: TestStep
  ref: string
  detail: string
  seen_at: string
}

/** A test's commission, as the ledger would have recorded it. */
export interface WorkedOut {
  plan: string
  paid_at: string
  payable_at: string
  currency: string
  rate_bps: number
  window_months: number | null
  basis_cents: number
  earned_cents: number
  /** How many payments settled the sale, and the first one's share of it. */
  payments: number
  first: { basis_cents: number; earned_cents: number }
}

export const isOpen = (run: TestRun, at = now()) => run.closed_at === null && run.expires_at > at

const newCode = () => {
  const letters = "abcdefghjkmnpqrstuvwxyz23456789"
  // 31 letters: 248 is the largest multiple under 256, so none comes up more than another.
  let code = ""
  while (code.length < 10)
    for (const byte of crypto.getRandomValues(new Uint8Array(16)))
      if (byte < 248 && code.length < 10) code += letters[byte % letters.length]
  return `test-${code}`
}

/** Starts a test of a product, ending the one before. */
export async function startTest(env: Env, product: Product): Promise<string> {
  const db = env.DB!
  // Avoid codes that partners were given before the shape was reserved.
  let code = newCode()
  while (await db.prepare("SELECT 1 FROM codes WHERE code = ?").bind(code).first()) code = newCode()
  const at = now()
  await db.batch([
    db.prepare("UPDATE test_runs SET closed_at = ? WHERE product = ? AND closed_at IS NULL").bind(at, product),
    db
      .prepare("INSERT INTO test_runs (code, product, started_at, expires_at) VALUES (?, ?, ?, ?)")
      .bind(code, product, at, new Date(Date.parse(at) + TEST_DAYS * DAY_MS).toISOString()),
  ])
  return code
}

export async function endTest(env: Env, product: Product): Promise<void> {
  await env
    .DB!.prepare("UPDATE test_runs SET closed_at = ? WHERE product = ? AND closed_at IS NULL")
    .bind(now(), product)
    .run()
}

/** The newest test of a product, open or not, with what it saw. */
export async function latestTest(env: Env, product: Product): Promise<{ run: TestRun; events: TestEvent[] } | null> {
  const db = env.DB!
  const run = await db
    .prepare("SELECT * FROM test_runs WHERE product = ? ORDER BY closed_at IS NULL DESC, started_at DESC LIMIT 1")
    .bind(product)
    .first<TestRun>()
  if (!run) return null
  const { results } = await db
    .prepare("SELECT step, ref, detail, seen_at FROM test_events WHERE code = ? ORDER BY seen_at DESC, ref")
    .bind(run.code)
    .all<TestEvent>()
  return { run, events: results }
}

/** The test a code belongs to, ended or not. */
export async function testRun(env: Env, code: string): Promise<TestRun | null> {
  if (!maybeTestCode(code)) return null
  return env.DB!.prepare("SELECT * FROM test_runs WHERE code = ?").bind(code).first<TestRun>()
}

/** The test's sale to go by, and the products whose endpoints take it as well. */
export interface TestSale {
  id: string
  seen: SaleSeen
  /** Unix seconds. */
  at: number
  takers: Product[]
}

/** Whether a sale says nothing for or against a commission. */
const inconclusive = ({ state }: SaleSeen) => state === "free" || state === "promotion"

/**
 * The newest sale, so a change that breaks things shows. An inconclusive one doesn't hide one that
 * worked. `events` are newest first.
 */
export function testSale(events: TestEvent[]): TestSale | null {
  const sales = events
    .filter((e) => e.step === "sale")
    .map((e): TestSale => {
      const { at, ...seen } = JSON.parse(e.detail) as SaleSeen & { at: number }
      const takers = events.filter((t) => t.step === "taken" && t.detail === e.ref).map((t) => t.ref.split(":")[0])
      return { id: e.ref, seen, at, takers }
    })
    // By when the sale was made, because Stripe keeps resending old ones that failed.
    .sort((a, b) => b.at - a.at)
  const newest = sales[0] ?? null
  if (!newest || !inconclusive(newest.seen) || newest.takers.length) return newest
  const before = sales.find((s) => !inconclusive(s.seen))
  return before?.seen.state === "worked" && before.takers.length === 0 ? before : newest
}

export interface Note {
  step: TestStep
  ref?: string
  detail?: string
}

type Where = { product: Product } | { code: string }

/** Subquery for the open test that `where` finds. ?1 is the product or code, ?2 the time. */
const openTest = (where: Where) =>
  `SELECT code FROM test_runs WHERE ${"product" in where ? "product" : "code"} = ?1 AND closed_at IS NULL AND expires_at > ?2`
const key = (where: Where) => ("product" in where ? where.product : where.code)

/** Adds a note to the open test, if any. A single statement, because this runs for every event. */
const note = (env: Env, where: Where, { step, ref = "", detail = "" }: Note): D1PreparedStatement =>
  env
    .DB!.prepare(
      `INSERT INTO test_events (code, step, ref, detail, seen_at) SELECT code, ?3, ?4, ?5, ?2 FROM (${openTest(where)}) WHERE true
       ON CONFLICT (code, step, ref) DO UPDATE SET detail = excluded.detail, seen_at = excluded.seen_at`,
    )
    .bind(key(where), now(), step, ref, detail)

/** Takes back what was noted. */
const forget = (env: Env, where: Where, step: TestStep, ref = ""): D1PreparedStatement =>
  env
    .DB!.prepare(`DELETE FROM test_events WHERE code IN (${openTest(where)}) AND step = ?3 AND ref = ?4`)
    .bind(key(where), now(), step, ref)

async function write(env: Env, statements: () => D1PreparedStatement[]): Promise<void> {
  try {
    await env.DB!.batch(statements())
  } catch (err) {
    console.error("[test referral] not noted:", (err as Error).message)
  }
}

/** Notes things about a test. */
export const noteForTest = (env: Env, code: string, seen: Note[]) =>
  write(env, () => seen.map((n) => note(env, { code }, n)))

/** A request to a product's endpoint had a signature that doesn't match its secret. */
export const badSignature = (env: Env, product: Product) =>
  write(env, () => [note(env, { product }, { step: "signature" })])

/** A signed event arrived, so the secret is right. `acted` is false for an ignored test-mode event. */
export const eventHeard = (
  env: Env,
  product: Product,
  sale: ProductConfig["sale"] | undefined,
  type: string,
  acted: boolean,
) =>
  write(env, () => [
    forget(env, { product }, "signature"),
    note(
      env,
      { product },
      acted
        ? { step: "event", ref: sale && SALE_EVENTS[sale].includes(type) ? "sale" : "other", detail: type }
        : { step: "test_mode" },
    ),
  ])

/** A sale without the test's code: the code it had instead, or null if it isn't relevant. */
export const uncodedSale = (env: Env, product: Product, sale: string, had: Uncoded | null) =>
  write(env, () =>
    had === null
      ? [forget(env, { product }, "uncoded", sale)]
      : [
          note(env, { product }, { step: "uncoded", ref: sale, detail: had }),
          env
            .DB!.prepare(
              `DELETE FROM test_events WHERE step = 'uncoded' AND (code, ref) IN (
                 SELECT code, ref FROM test_events WHERE step = 'uncoded' AND code IN (${openTest({ product })})
                 ORDER BY seen_at DESC, ref DESC LIMIT -1 OFFSET ${MAX_UNCODED})`,
            )
            .bind(product, now()),
        ],
  )

/** A sale with the test's code reached its product's endpoint. */
export const saleSeen = (env: Env, run: TestRun, sale: string, at: number, seen: SaleSeen) =>
  noteForTest(env, run.code, [{ step: "sale", ref: sale, detail: JSON.stringify({ at, ...seen }) }])

/** The test's equivalent of promotion_credits: set or dropped by the first invoice, used by later ones. */
export async function testPromotion(env: Env, run: TestRun, subscription: string): Promise<PromotionCredit | null> {
  const row = await env
    .DB!.prepare("SELECT detail FROM test_events WHERE code = ? AND step = 'promotion' AND ref = ?")
    .bind(run.code, subscription)
    .first<{ detail: string }>()
  return row && (JSON.parse(row.detail) as PromotionCredit)
}

export const keepTestPromotion = (env: Env, run: TestRun, subscription: string, credit: PromotionCredit | null) =>
  write(env, () => [
    credit
      ? note(env, { code: run.code }, { step: "promotion", ref: subscription, detail: JSON.stringify(credit) })
      : forget(env, { code: run.code }, "promotion", subscription),
  ])

/** A sale with the test's code reached another product's endpoint, which would or wouldn't take it. */
export const saleElsewhere = (env: Env, run: TestRun, sale: string, product: Product, taken: boolean) => {
  const ref = `${product}:${sale}`
  return write(env, () => [
    taken
      ? note(env, { code: run.code }, { step: "taken", ref, detail: sale })
      : forget(env, { code: run.code }, "taken", ref),
  ])
}

/** The products with no sale recorded and no test that worked. Empty if that can't be read. */
export async function untested(env: Env, products: Product[]): Promise<Product[]> {
  try {
    // CASE, because SQLite may evaluate the detail before the step, and only a sale's is JSON.
    const { results } = await env
      .DB!.prepare(
        `SELECT p.value AS product FROM json_each(?) p
         WHERE NOT EXISTS (SELECT 1 FROM commissions c WHERE c.product = p.value)
           AND p.value NOT IN (
             SELECT r.product FROM test_runs r JOIN test_events s ON s.code = r.code
             WHERE CASE s.step WHEN 'sale' THEN json_extract(s.detail, '$.state') END IN ('free', 'worked') AND NOT EXISTS (
               SELECT 1 FROM test_events t WHERE t.code = s.code AND t.step = 'taken' AND t.detail = s.ref))`,
      )
      .bind(JSON.stringify(products))
      .all<{ product: Product }>()
    return results.map((r) => r.product)
  } catch (err) {
    console.error("[test referral] the products not tested can't be read:", (err as Error).message)
    return []
  }
}
