/**
 * The commission ledger: recording sales, reconciling refunds and disputes,
 * the daily sweep, and payouts.
 */

import { productConfig, productIds, program, type ProductConfig } from "./config"
import { isUniqueViolation, type D1Database, type D1PreparedStatement, type D1Result } from "./d1"
import type { Env, Product } from "./env"
import { currencyDigits } from "./money"
import { foldEmail } from "./partner-fields"
import { FILE_ROW, waitingCents } from "./paypal-file"
import { DAY_MS, now } from "./time"

export interface CommissionRow {
  id: string
  public_id: string
  parent_id: string | null
  product: Product
  partner_id: number
  code: string
  plan: string
  customer_ref: string | null
  charge_id: string | null
  payment_intent: string | null
  /** What the payment put towards this sale, tax included. Null on adjustment rows. */
  charged_cents: number | null
  basis_cents: number
  rate_bps: number
  currency: string
  earned_cents: number
  amount_cents: number
  paid_at: string
  window_at: string
  /** The product's window when the sale was recorded. Null: no limit. */
  window_months: number | null
  payable_at: string
  state: "held" | "payable" | "paid" | "reversed"
  /**
   * refund, dispute, self_referral or outside_window. A paid row can carry
   * outside_window: it stays paid and an adjustment row takes the money back.
   */
  reversed_reason: string | null
  payout_id: string | null
  created_at: string
  updated_at: string
}

interface CodeOwner {
  code: string
  partner_id: number
  /** Set by an admin; overrides the product's rate. */
  own_rate_bps: number | null
  status: "pending" | "active" | "disabled"
  email: string
  paypal_email: string | null
}

/** Used when the config sets no minimumPayout. */
const DEFAULT_MINIMUM_PAYOUT = 25

/**
 * In the currency's smallest unit; smaller balances roll over to the next month.
 * One number of whole units serves every currency, whatever each is worth.
 */
export const minimumPayout = (currency: string) =>
  (program().minimumPayout ?? DEFAULT_MINIMUM_PAYOUT) * 10 ** currencyDigits(currency)

/**
 * A payment counts only if it falls at least this long before the window's
 * end. Both ends are normally billing period starts, which line up exactly, but
 * a sale with no period is dated when it was paid, a little after its period
 * began. Measured from that, the 13th monthly payment would land just before
 * the 12-month mark. Half a day is far more than that drift, and less than the
 * shortest billing period (a day), so no payment that should earn is lost.
 */
const WINDOW_GRACE_MS = DAY_MS / 2

export function addMonths(iso: string, months: number): Date {
  const d = new Date(iso)
  const day = d.getUTCDate()
  d.setUTCDate(1)
  d.setUTCMonth(d.getUTCMonth() + months)
  // Jan 31 + 1 month is the last day of February, not March 3.
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()
  d.setUTCDate(Math.min(day, last))
  return d
}

export function insideWindow(firstPaidAt: string, paidAt: string, months: number): boolean {
  return new Date(paidAt).getTime() < addMonths(firstPaidAt, months).getTime() - WINDOW_GRACE_MS
}

/** Reasons a sale earns nothing whatever happens to its charge, so refunds and disputes leave it alone. */
const OWN_REASONS = ["self_referral", "outside_window"]
const OWN_REASONS_SQL = OWN_REASONS.map((r) => `'${r}'`).join(", ")

/** Dispute statuses that take the disputed money back: open, or lost. */
const TAKING_DISPUTES = ["needs_response", "under_review", "lost"]
const TAKING_DISPUTES_SQL = TAKING_DISPUTES.map((d) => `'${d}'`).join(", ")
export const disputeTakes = (status: string) => TAKING_DISPUTES.includes(status)

/** Dispute statuses that are final. */
const FINAL_DISPUTE_SQL = "'won', 'lost', 'warning_closed', 'prevented'"

const commissionOn = (basisCents: number, rateBps: number) => Math.round((basisCents * rateBps) / 10_000)

/** One payment towards a sale, and how much of the sale it paid. */
export interface Payment {
  paymentIntent: string | null
  chargeId: string | null
  amount: number
}

export interface Sale {
  /** Invoice id (subscription) or payment intent id (one_time). */
  id: string
  product: Product
  /** Already normalized by the caller. */
  code: string
  /** Set when the code was read from a Checkout Session's client_reference_id, which a site may use for an id of its own. */
  codeFromReference?: boolean
  plan: string
  /** Stripe customer id; the window is per customer. */
  customerRef: string | null
  chargeId: string | null
  paymentIntent: string | null
  /** Looks up the payments when the event doesn't name one. Called only once the sale is known to earn. */
  findPayments?: () => Promise<Payment[]>
  /** What the customer paid, tax included. */
  chargedCents: number
  basisCents: number
  currency: string
  paidAt: string
  /**
   * Start of the billing period paid for; the subscription window is measured
   * from it. Measuring from paidAt would let a late first payment (failed and
   * retried) push the window past the 13th billing date.
   */
  windowAt: string
  /** Compared with the partner's emails to catch self-referral; never stored. */
  customerEmail: string | null
  /** The promotion code that named the partner, as the customer typed it. Absent when a link did. */
  promotionCode?: string | null
}

/**
 * Whether the code is, or was, an active partner's. A promotion code counts only then: one that spells a
 * disabled partner's code credits nobody, and must not take the sale from the partner whose link was followed.
 * With `current`, a code the partner has since replaced doesn't count: the company may want its text back.
 */
export async function isActivePartnerCode(env: Env, code: string, current = false): Promise<boolean> {
  const owner = await env
    .DB!.prepare("SELECT p.status, c.disabled_at FROM codes c JOIN partners p ON p.id = c.partner_id WHERE c.code = ?")
    .bind(code)
    .first<{ status: string; disabled_at: string | null }>()
  return owner?.status === "active" && !(current && owner.disabled_at !== null)
}

/** Whether a code is or was a partner's, whatever has become of them. */
export const isPartnerCode = async (env: Env, code: string): Promise<boolean> =>
  (await env.DB!.prepare("SELECT 1 FROM codes WHERE code = ?").bind(code).first()) !== null

/** How a sale found its partner: the partner's code, and the promotion code typed if that is what named them. */
export interface Credit {
  code: string
  promotionCode: string | null
}

/** Whether two codes are, or were, the same partner's. */
export async function samePartner(env: Env, a: string, b: string): Promise<boolean> {
  if (a === b) return true
  const shared = await env
    .DB!.prepare("SELECT 1 FROM codes a JOIN codes b ON b.partner_id = a.partner_id WHERE a.code = ? AND b.code = ?")
    .bind(a, b)
    .first()
  return shared !== null
}

/** Remembers that a subscription's invoices go to the partner whose promotion code its first invoice carried. */
export async function keepPromotionCredit(
  env: Env,
  product: Product,
  subscription: string,
  credit: Credit & { promotionCode: string },
): Promise<void> {
  await env
    .DB!.prepare(
      `INSERT INTO promotion_credits (product, subscription, code, promotion_code) VALUES (?, ?, ?, ?)
       ON CONFLICT (product, subscription) DO UPDATE SET code = excluded.code, promotion_code = excluded.promotion_code`,
    )
    .bind(product, subscription, credit.code, credit.promotionCode)
    .run()
}

/** Forgets a subscription's promotion code credit: its first invoice, read again, no longer carries a partner's code. */
export async function dropPromotionCredit(env: Env, product: Product, subscription: string): Promise<void> {
  await env
    .DB!.prepare("DELETE FROM promotion_credits WHERE product = ? AND subscription = ?")
    .bind(product, subscription)
    .run()
}

/**
 * The promotion code credit kept for a subscription, whatever has become of its partner. While they are
 * disabled the sale is refused as any sale of theirs is, and goes to nobody else: the subscription is
 * theirs again once they are active.
 */
export async function promotionCredit(env: Env, product: Product, subscription: string): Promise<Credit | null> {
  const kept = await env
    .DB!.prepare("SELECT code, promotion_code FROM promotion_credits WHERE product = ? AND subscription = ?")
    .bind(product, subscription)
    .first<{ code: string; promotion_code: string }>()
  return kept && { code: kept.code, promotionCode: kept.promotion_code }
}

/**
 * Notes a sale that named a partner or a product and wasn't recorded, for the admin's page and the
 * weekly summary. Never throws: the note must not fail the webhook, which answers as it would have.
 */
export async function noteUnrecorded(
  env: Env,
  product: Product,
  sale: string | null,
  reason: string,
  code: string | null = null,
): Promise<void> {
  if (!sale) return
  try {
    await env
      .DB!.prepare(
        // Not a sale that is recorded: on one Stripe account, another product's endpoint may have taken it.
        `INSERT INTO unrecorded (product, sale, reason, code, seen_at)
         SELECT ?1, ?2, ?3, ?4, ?5 WHERE NOT EXISTS (SELECT 1 FROM commissions WHERE id = ?2)
         ON CONFLICT (sale) DO UPDATE
           SET product = excluded.product, reason = excluded.reason, code = excluded.code, seen_at = excluded.seen_at`,
      )
      .bind(product, sale, reason.slice(0, 300), code, now())
      .run()
  } catch (err) {
    console.error(`[partners] the unrecorded sale ${sale} was not noted:`, (err as Error).message)
  }
}

/**
 * Takes a sale off the list of those not recorded: whatever product's endpoint noted it, or only the
 * note `product`'s own endpoint left. Never throws, as noteUnrecorded doesn't.
 *
 * A sale's row is kept right by two rules, and nothing else clears one. Each delivery of a sale to a
 * product's endpoint first drops that product's own note, and writes it again only if it still refuses
 * the sale, so a note never outlives its reason. And a sale that reaches the ledger drops the note
 * whoever left it, since on a shared Stripe account that may have been another product's endpoint.
 */
export async function clearUnrecorded(env: Env, sale: string, product?: Product): Promise<void> {
  try {
    await env
      .DB!.prepare("DELETE FROM unrecorded WHERE sale = ?1 AND (?2 IS NULL OR product = ?2)")
      .bind(sale, product ?? null)
      .run()
  } catch (err) {
    console.error(`[partners] the unrecorded sale ${sale} was not cleared:`, (err as Error).message)
  }
}

export type SaleOutcome =
  "recorded" | "self_referral" | "duplicate" | "unknown_code" | "inactive_partner" | "outside_window" | "no_program"

/** The rows of one sale: its id, and "<id>:pay:<n>" from its second payment on. (";" is the character after ":".) */
const SALE_ROWS_SQL = "(id = ?1 OR (id > ?1 || ':pay:' AND id < ?1 || ':pay;')) AND parent_id IS NULL"

/** Splits a whole number of cents in proportion to weights. The parts add up to it exactly. */
function split(cents: number, weights: number[]): number[] {
  const total = weights.reduce((a, b) => a + b, 0)
  let sum = 0
  let given = 0
  return weights.map((w) => {
    sum += w
    // With nothing to go by, the first takes it all.
    const upTo = total > 0 ? Math.round((cents * sum) / total) : cents
    const part = upTo - given
    given = upTo
    return part
  })
}

/** What a sale earns, before anyone is credited: one part for each payment that settled it. */
export interface Worth {
  rateBps: number
  payableAt: string
  parts: { payment: Payment; basisCents: number; earnedCents: number }[]
}

/**
 * Works out a sale's commission and stores nothing. Asks Stripe for the payments if the event didn't
 * name them. A test referral goes through this too (rehearse in stripe/rehearsal.ts), so what it shows is what a
 * real sale would earn.
 */
export async function worthOf(sale: Sale, terms: ProductConfig["terms"], ownRateBps: number | null): Promise<Worth> {
  const payments = (await sale.findPayments?.()) ?? [
    { paymentIntent: sale.paymentIntent, chargeId: sale.chargeId, amount: sale.chargedCents },
  ]
  // In a fixed order, so two deliveries at once give each payment the same id.
  const order = (p: Payment) => p.paymentIntent ?? p.chargeId ?? ""
  payments.sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0))

  const rateBps = ownRateBps ?? terms.rateBps
  const weights = payments.map((p) => p.amount)
  const bases = split(sale.basisCents, weights)
  const earnings = split(commissionOn(sale.basisCents, rateBps), weights)
  return {
    rateBps,
    payableAt: new Date(new Date(sale.paidAt).getTime() + terms.holdDays * DAY_MS).toISOString(),
    parts: payments.map((payment, i) => ({ payment, basisCents: bases[i], earnedCents: earnings[i] })),
  }
}

/**
 * Records a sale as one commission per payment. Nearly every sale has one. An
 * invoice settled by several gets a row for each, with its share of the sale,
 * so a refund or dispute of one payment touches only what that payment earned.
 */
export async function recordSale(env: Env, sale: Sale): Promise<SaleOutcome> {
  const outcome = await saveSale(env, sale)
  // Outside saveSale's batch, so a failure here (the table missing, say) loses no sale.
  if (outcome === "recorded" || outcome === "self_referral" || outcome === "duplicate")
    await clearUnrecorded(env, sale.id)
  return outcome
}

async function saveSale(env: Env, sale: Sale): Promise<SaleOutcome> {
  const db = env.DB!
  const terms = productConfig(sale.product)?.terms
  const [owner, { results: existing }, first] = await Promise.all([
    db
      .prepare(
        `SELECT c.code, c.partner_id, p.status, p.email, p.paypal_email, r.rate_bps AS own_rate_bps
         FROM codes c JOIN partners p ON p.id = c.partner_id
           LEFT JOIN partner_rates r ON r.partner_id = c.partner_id AND r.product = ?2
         WHERE c.code = ?1`,
      )
      .bind(sale.code, sale.product)
      .first<CodeOwner>(),
    db
      .prepare(`SELECT charge_id, payment_intent FROM commissions WHERE ${SALE_ROWS_SQL}`)
      .bind(sale.id)
      .all<{ charge_id: string | null; payment_intent: string | null }>(),
    sale.customerRef
      ? db
          .prepare(
            "SELECT MIN(window_at) AS first FROM commissions WHERE product = ? AND customer_ref = ? AND parent_id IS NULL",
          )
          .bind(sale.product, sale.customerRef)
          .first<{ first: string | null }>()
      : null,
  ])

  // Reconcile even though the sale is recorded: a delivery that inserted the
  // row and then failed is retried, and a refund may have arrived in between.
  if (existing.length) {
    const statements = existing.flatMap((r) => reconcileStatements(db, r.charge_id, r.payment_intent))
    if (statements.length) await db.batch(statements)
    await closeWindow(db, sale)
    return "duplicate"
  }
  if (!owner) {
    console.warn(`[partners] ${sale.product} sale ${sale.id} has unknown code "${sale.code}"; ignored`)
    // A partner has a code only once approved; until then it is the one their application asked for.
    const applicant = await db
      .prepare("SELECT 1 FROM partners WHERE status = 'pending' AND requested_code = ? LIMIT 1")
      .bind(sale.code)
      .first()
    await noteUnrecorded(
      env,
      sale.product,
      sale.id,
      applicant
        ? "an application that is still waiting asked for this code"
        : sale.codeFromReference
          ? 'no partner has this code. It came from client_reference_id: if your checkout puts an id of its own there, set codeIn: "metadata" on the product'
          : "no partner has this code",
      sale.code,
    )
    return "unknown_code"
  }
  if (owner.status !== "active") {
    console.warn(
      `[partners] ${sale.product} sale ${sale.id} has code "${sale.code}", which belongs to a ${owner.status} partner; ignored`,
    )
    // Not noted for the owner: disabling a partner was their own decision.
    return "inactive_partner"
  }
  if (!terms) return "no_program"
  if (terms.months !== null && first?.first && !insideWindow(first.first, sale.windowAt, terms.months)) {
    return "outside_window"
  }

  const { rateBps, payableAt, parts } = await worthOf(sale, terms, owner.own_rate_bps)

  const email = sale.customerEmail ? foldEmail(sale.customerEmail) : null
  const selfReferral =
    email !== null &&
    (email === foldEmail(owner.email) || (owner.paypal_email !== null && email === foldEmail(owner.paypal_email)))
  const [state, reason] = selfReferral ? ["reversed", "self_referral"] : ["held", null]

  const stamp = now()
  // Reconciled in the same transaction, in case a refund or dispute arrived before the sale.
  const [insert] = await db.batch([
    ...parts.map(({ payment, basisCents, earnedCents }, i) =>
      db
        .prepare(
          `INSERT INTO commissions (id, product, partner_id, code, plan, customer_ref, charge_id, payment_intent,
             charged_cents, basis_cents, rate_bps, currency, earned_cents, amount_cents, paid_at, window_at,
             window_months, payable_at, state, reversed_reason, created_at, updated_at, promotion_code)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO NOTHING`,
        )
        .bind(
          i === 0 ? sale.id : `${sale.id}:pay:${i + 1}`,
          sale.product,
          owner.partner_id,
          owner.code,
          sale.plan,
          sale.customerRef,
          payment.chargeId,
          payment.paymentIntent,
          payment.amount || (parts.length === 1 ? sale.chargedCents : null),
          basisCents,
          rateBps,
          sale.currency,
          earnedCents,
          earnedCents,
          sale.paidAt,
          sale.windowAt,
          terms.months,
          payableAt,
          state,
          reason,
          stamp,
          stamp,
          sale.promotionCode ?? null,
        ),
    ),
    ...parts.flatMap(({ payment }) => reconcileStatements(db, payment.chargeId, payment.paymentIntent)),
  ])

  await closeWindow(db, sale)
  if (insert.meta.changes === 0) return "duplicate"
  return selfReferral ? "self_referral" : "recorded"
}

/**
 * Reverses the customer's sales that fall outside the window. Stripe doesn't
 * deliver in order, so a 13th invoice can be recorded before the 1st, and only
 * the 1st shows where the window starts. A sale already paid out is taken back
 * with an adjustment row.
 *
 * The sales are read after this one is stored, so two recorded at once can't
 * both miss each other.
 */
async function closeWindow(db: D1Database, sale: Sale): Promise<void> {
  if (!sale.customerRef || productConfig(sale.product)?.sale !== "subscription") return
  const { results: sales } = await db
    .prepare(
      `SELECT id, window_at, window_months, reversed_reason FROM commissions
       WHERE product = ? AND customer_ref = ? AND parent_id IS NULL ORDER BY window_at`,
    )
    .bind(sale.product, sale.customerRef)
    .all<{ id: string; window_at: string; window_months: number | null; reversed_reason: string | null }>()
  const start = sales[0]?.window_at
  // Each sale is held to the window it was recorded under, not today's terms.
  // Sales already dealt with are skipped, so running this again changes nothing.
  const outside = sales.filter(
    (s) =>
      s.window_months !== null &&
      !OWN_REASONS.includes(s.reversed_reason ?? "") &&
      !insideWindow(start!, s.window_at, s.window_months),
  )
  if (outside.length === 0) return
  const ids = JSON.stringify(outside.map((s) => s.id))
  const stamp = now()
  // Checked again in the statements, in case another request got there first.
  const todo = `id IN (SELECT value FROM json_each(?1)) AND coalesce(reversed_reason, '') NOT IN (${OWN_REASONS_SQL})`
  await db.batch([
    db
      .prepare(
        `WITH d AS (
           SELECT m.*,
             m.amount_cents + coalesce((SELECT SUM(a.amount_cents) FROM commissions a WHERE a.parent_id = m.id), 0) AS net,
             (SELECT COUNT(*) FROM commissions a WHERE a.parent_id = m.id) AS n
           FROM commissions m WHERE ${todo} AND m.state = 'paid'
         )
         INSERT INTO commissions (id, parent_id, product, partner_id, code, plan, customer_ref, charge_id, payment_intent,
           basis_cents, rate_bps, currency, earned_cents, amount_cents, paid_at, window_at, payable_at, state,
           created_at, updated_at)
         SELECT d.id || ':adj:' || (d.n + 1), d.id, d.product, d.partner_id, d.code, 'Outside window',
           d.customer_ref, d.charge_id, d.payment_intent, 0, d.rate_bps, d.currency, -d.net, -d.net,
           ?2, d.window_at, ?2, 'payable', ?2, ?2
         FROM d WHERE d.net <> 0
         ON CONFLICT (id) DO NOTHING`,
      )
      .bind(ids, stamp),
    // A paid row stays paid: its adjustment row carries the money back.
    db
      .prepare(
        `UPDATE commissions SET state = CASE WHEN state = 'paid' THEN 'paid' ELSE 'reversed' END,
           reversed_reason = 'outside_window', updated_at = ?2
         WHERE ${todo}`,
      )
      .bind(ids, stamp),
  ])
}

export interface ChargeUpdate {
  id: string
  paymentIntent: string | null
  /** The charge's amount and running refund total, and the time of the event that reported it (unix seconds). */
  refunded?: { of: number; amount: number; at: number }
  /** One of the charge's disputes, and how much of the charge it is for. */
  dispute?: { id: string; amount: number; status: string; at: number }
}

/** Stores what an event says about a charge and reconciles its commissions, in one transaction. */
export async function updateCharge(env: Env, update: ChargeUpdate): Promise<void> {
  const db = env.DB!
  const { refunded, dispute } = update
  await db.batch([
    db
      .prepare(
        `INSERT INTO charges (id, payment_intent, amount, amount_refunded, refunded_at, updated_at)
         VALUES (?1, ?2, ?3, coalesce(?4, 0), ?5, ?6)
         ON CONFLICT (id) DO UPDATE SET
           payment_intent = coalesce(charges.payment_intent, excluded.payment_intent),
           amount = coalesce(excluded.amount, charges.amount),
           -- The newest report wins: a failed refund makes the total go down.
           -- Reports from the same second take the larger.
           amount_refunded = CASE WHEN ?4 IS NOT NULL AND (?5 > coalesce(charges.refunded_at, 0)
               OR (?5 = charges.refunded_at AND ?4 > charges.amount_refunded))
             THEN ?4 ELSE charges.amount_refunded END,
           refunded_at = CASE WHEN ?5 IS NULL THEN charges.refunded_at ELSE max(coalesce(charges.refunded_at, 0), ?5) END,
           updated_at = excluded.updated_at`,
      )
      .bind(
        update.id,
        update.paymentIntent,
        refunded?.of ?? null,
        refunded?.amount ?? null,
        refunded?.at ?? null,
        now(),
      ),
    ...(dispute
      ? [
          db
            .prepare(
              // Newer wins. Events from the same second can arrive in either
              // order, so on a tie a final status (won, lost...) beats an open one.
              `INSERT INTO disputes (id, charge_id, amount, status, status_at) VALUES (?1, ?2, ?3, ?4, ?5)
               ON CONFLICT (id) DO UPDATE SET
                 amount = excluded.amount, status = excluded.status, status_at = excluded.status_at
               WHERE excluded.status_at > disputes.status_at
                 OR (excluded.status_at = disputes.status_at
                   AND (excluded.status IN (${FINAL_DISPUTE_SQL}) OR disputes.status NOT IN (${FINAL_DISPUTE_SQL})))`,
            )
            .bind(dispute.id, update.id, dispute.amount, dispute.status, dispute.at),
        ]
      : []),
    ...reconcileStatements(db, update.id, update.paymentIntent, dispute ? "Dispute" : "Refund"),
  ])
}

/** Whether an event has given the charge's amount yet. */
export async function chargeAmountKnown(env: Env, chargeId: string): Promise<boolean> {
  return !!(await env.DB!.prepare("SELECT 1 FROM charges WHERE id = ? AND amount IS NOT NULL").bind(chargeId).first())
}

export interface UnclearRefundTotal {
  charge: string
  /** The product of a sale on the charge. */
  product: Product
  /** The second (unix) the report and the failed refund share. Null: it is the charge's amount that isn't known. */
  at: number | null
}

/** A failed refund shares a second with charge `c`'s last report, so its refund total is a guess. */
const tiedFailure = (c: string) =>
  `EXISTS (SELECT 1 FROM refund_failures tf
     WHERE tf.charge_id = ${c}.id AND tf.failed_at = ${c}.refunded_at AND tf.created <= ${c}.refunded_at)`

/** True for commission row `m` while a charge it is on has a guessed refund total. */
const onUnclearCharge = (m: string) =>
  `EXISTS (SELECT 1 FROM charges uc
     WHERE (uc.id = ${m}.charge_id OR (uc.payment_intent IS NOT NULL AND uc.payment_intent = ${m}.payment_intent))
       AND ${tiedFailure("uc")})`

/**
 * Charges whose refund total rests on the guess in TARGETS: a failed refund
 * shares a second with the last report, so the report may or may not count
 * it, and only Stripe can say. Also charges under a dispute whose amount no
 * event has given, so the disputed share rests on the guess in TARGETS. A
 * one-time sale's payment is all its own, so there it is no guess. Charges
 * with no sale are left out.
 *
 * With no charge named, this is the daily run's next batch: the charges it
 * has waited longest to ask about, marked as asked. A charge Stripe can't
 * answer for goes to the back, so it never keeps the run from the others.
 */
export async function unclearRefundTotals(
  env: Env,
  chargeId: string | null,
  limit = 50,
): Promise<UnclearRefundTotal[]> {
  const db = env.DB!
  const { results } = await db
    .prepare(
      `SELECT c.id AS charge, m.product, c.refunded_at AS at FROM charges c
         JOIN commissions m ON m.parent_id IS NULL
           AND (m.charge_id = c.id OR (c.payment_intent IS NOT NULL AND m.payment_intent = c.payment_intent))
       WHERE (?1 IS NULL OR c.id = ?1) AND (${tiedFailure("c")}
         OR (c.amount IS NULL AND m.product NOT IN (SELECT value FROM json_each(?3))
           AND EXISTS (SELECT 1 FROM disputes d WHERE d.charge_id = c.id AND d.status IN (${TAKING_DISPUTES_SQL}))))
       GROUP BY c.id ORDER BY coalesce(c.refund_asked_at, 0), c.refunded_at, c.id LIMIT ?2`,
    )
    .bind(chargeId, limit, JSON.stringify(productIds().filter((id) => productConfig(id)?.sale === "one_time")))
    .all<UnclearRefundTotal>()
  if (!chargeId && results.length) {
    await db
      .prepare("UPDATE charges SET refund_asked_at = ?1 WHERE id IN (SELECT value FROM json_each(?2))")
      .bind(Math.floor(Date.now() / 1000), JSON.stringify(results.map((r) => r.charge)))
      .run()
  }
  return results
}

/** A refund failed or was cancelled, so the money stayed with us and the commission comes back. */
export async function recordRefundFailure(
  env: Env,
  refund: { id: string; chargeId: string; amount: number; created: number; failedAt: number },
): Promise<void> {
  const db = env.DB!
  await db.batch([
    db
      .prepare(
        // Stripe can report one failure twice; the earlier time is when the money came back.
        `INSERT INTO refund_failures (id, charge_id, amount, created, failed_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET failed_at = min(failed_at, excluded.failed_at)`,
      )
      .bind(refund.id, refund.chargeId, refund.amount, refund.created, refund.failedAt),
    ...reconcileStatements(db, refund.chargeId, null),
  ])
}

/**
 * CTEs shared by the reconcile statements: the charge, and what each sale on
 * it should earn now. Refunds, and disputes that are open or lost, each take off their share of the
 * charge. Inquiries (warning_*), won and prevented disputes leave the money with us.
 */
const TARGETS = `
  c AS (
    SELECT * FROM charges WHERE id = ?1 OR (?2 IS NOT NULL AND payment_intent = ?2)
    -- The charge named, when there is one, over another charge on the same payment intent.
    ORDER BY coalesce(id = ?1, 0) DESC, updated_at DESC LIMIT 1
  ),
  -- Refunds in Stripe's last reported total that have since failed or been
  -- cancelled. "later" failed after the report. "tied" failed in the same
  -- second and are assumed to be in the total if they fit. That is a guess,
  -- which settleRefundTotals (stripe/charges.ts) replaces with Stripe's own total.
  f AS (
    SELECT coalesce(SUM(CASE WHEN f.failed_at > c.refunded_at THEN f.amount END), 0) AS later,
      coalesce(SUM(CASE WHEN f.failed_at = c.refunded_at THEN f.amount END), 0) AS tied
    FROM c LEFT JOIN refund_failures f ON f.charge_id = c.id AND f.created <= c.refunded_at
  ),
  ch AS (
    SELECT c.id, c.payment_intent, c.amount,
      coalesce((SELECT SUM(d.amount) FROM disputes d
        WHERE d.charge_id = c.id AND d.status IN (${TAKING_DISPUTES_SQL})), 0) AS disputed,
      -- A tied failure larger than what is left of the total can't be in it.
      -- Kept between nothing and the whole charge, so no mix of reports can
      -- raise a commission above what the sale earned.
      max(0, min(coalesce(c.amount, c.amount_refunded), c.amount_refunded - f.later
        - CASE WHEN f.tied <= c.amount_refunded - f.later THEN f.tied ELSE 0 END)) AS refunded
    FROM c, f
  ),
  -- What went back, out of what was paid. A refunded part can be disputed as
  -- well, so together they can pass the total. One payment can pay several
  -- invoices, so until the charge's amount is known, the total is what all
  -- the sales on it were paid. If that isn't known either, a dispute is taken
  -- to be for the whole charge.
  s AS (
    SELECT m.id, m.earned_cents, ch.disputed, ch.refunded + ch.disputed AS back,
      coalesce(ch.amount,
        (SELECT CASE WHEN COUNT(*) = COUNT(p.charged_cents) THEN SUM(p.charged_cents) END FROM commissions p
          WHERE +p.parent_id IS NULL
            AND (p.charge_id = ch.id OR (ch.payment_intent IS NOT NULL AND p.payment_intent = ch.payment_intent))),
        ch.disputed) AS total
    FROM commissions m JOIN ch ON m.charge_id = ch.id OR (ch.payment_intent IS NOT NULL AND m.payment_intent = ch.payment_intent)
    WHERE +m.parent_id IS NULL AND coalesce(m.reversed_reason, '') NOT IN (${OWN_REASONS_SQL})
  ),
  e AS (
    SELECT s.*, CAST(round(CASE WHEN total > 0 THEN earned_cents * (max(0, total - back) * 1.0 / total) ELSE earned_cents END)
      AS INTEGER) AS earns
    FROM s
  ),
  t AS (
    SELECT id, earns, disputed,
      -- A sale that earned nothing (a 0% rate) is reversed only when all of its charge went back.
      CASE WHEN earns = 0 AND (earned_cents > 0 OR (total > 0 AND back >= total))
        THEN CASE WHEN disputed > 0 THEN 'dispute' ELSE 'refund' END END AS reason
    FROM e
  )`

/**
 * Brings every sale on a charge in line with its refunds and dispute. It
 * recomputes from the charge's stored state, so the order and number of
 * Stripe's events don't matter. Callers run the statements in one batch (one
 * transaction), so nothing changes between computing and writing.
 *
 * - Not yet paid out: the row's amount and state are set from the charge.
 *   Earning nothing reverses it; earning again (a dispute won, a refund that
 *   failed) returns it to held, or to payable if the hold is over.
 * - Paid out: the difference goes on a new adjustment row, '<id>:adj:<n>',
 *   that nets against the partner's next payout. The row is written as
 *   payable, not held: a held clawback would stay out of the payable balance
 *   until the next sweep, and a payout recorded before then would pay money
 *   already taken back.
 * - Refund total a guess (see unclearRefundTotals): nothing the charge earns
 *   is payable. Payable rows go back to held, and sweep leaves them there
 *   until Stripe's own total is stored.
 */
function reconcileStatements(
  db: D1Database,
  chargeId: string | null,
  paymentIntent: string | null,
  /** What took the money back, for an adjustment's label. Unset: a dispute if there is one. */
  cause: "Refund" | "Dispute" | null = null,
): D1PreparedStatement[] {
  if (!chargeId && !paymentIntent) return []
  const stamp = now()
  return [
    db
      .prepare(
        `WITH ${TARGETS}
         UPDATE commissions SET
           state = CASE
             WHEN t.reason IS NOT NULL THEN 'reversed'
             WHEN commissions.state = 'reversed' THEN CASE WHEN commissions.payable_at > ?3 THEN 'held' ELSE 'payable' END
             ELSE commissions.state END,
           reversed_reason = t.reason,
           amount_cents = t.earns,
           updated_at = ?3
         FROM t
         WHERE commissions.id = t.id AND commissions.state <> 'paid'
           AND (commissions.amount_cents <> t.earns
             OR (commissions.state = 'reversed') <> (t.reason IS NOT NULL)
             OR commissions.reversed_reason IS NOT t.reason)`,
      )
      .bind(chargeId, paymentIntent, stamp),
    db
      .prepare(
        `WITH ${TARGETS},
         d AS (
           SELECT m.*, t.disputed,
             t.earns - m.amount_cents
               - coalesce((SELECT SUM(a.amount_cents) FROM commissions a WHERE a.parent_id = m.id), 0) AS delta,
             (SELECT COUNT(*) FROM commissions a WHERE a.parent_id = m.id) AS n
           FROM commissions m JOIN t ON t.id = m.id WHERE m.state = 'paid'
         )
         INSERT INTO commissions (id, parent_id, product, partner_id, code, plan, customer_ref, charge_id, payment_intent,
           basis_cents, rate_bps, currency, earned_cents, amount_cents, paid_at, window_at, payable_at, state,
           created_at, updated_at)
         SELECT d.id || ':adj:' || (d.n + 1), d.id, d.product, d.partner_id, d.code,
           CASE WHEN d.delta > 0 THEN 'Reinstated'
             ELSE coalesce(?4, CASE WHEN d.disputed > 0 THEN 'Dispute' ELSE 'Refund' END) END,
           d.customer_ref, d.charge_id, d.payment_intent, 0, d.rate_bps, d.currency, d.delta, d.delta,
           ?3, d.window_at, ?3, 'payable', ?3, ?3
         FROM d WHERE d.delta <> 0
         ON CONFLICT (id) DO NOTHING`,
      )
      .bind(chargeId, paymentIntent, stamp, cause),
    // Clawbacks (negative rows) stay payable: taking back too little is the costlier mistake.
    db
      .prepare(
        `WITH ${TARGETS}
         UPDATE commissions SET state = 'held', updated_at = ?3
         WHERE state = 'payable' AND amount_cents > 0
           AND (id IN (SELECT id FROM t) OR parent_id IN (SELECT id FROM t))
           AND ${onUnclearCharge("commissions")}`,
      )
      .bind(chargeId, paymentIntent, stamp),
  ]
}

/** The daily cron. Returns how many commissions became payable. */
export async function sweep(env: Env, at = now()): Promise<number> {
  const db = env.DB!
  const [{ meta }] = await db.batch([
    db
      .prepare(
        `UPDATE commissions SET state = 'payable', updated_at = ?1
         WHERE state = 'held' AND payable_at <= ?1 AND NOT ${onUnclearCharge("commissions")}`,
      )
      .bind(at),
    db.prepare("DELETE FROM login_links WHERE expires_at <= ?").bind(at),
    db.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(at),
    db
      .prepare("DELETE FROM email_change_requests WHERE requested_at <= ?")
      .bind(new Date(Date.parse(at) - DAY_MS).toISOString()),
  ])
  return meta.changes
}

export type PayoutResult =
  | { ok: true; id: string; amountCents: number }
  /** balanceCents is set when the balance isn't the one expected: what it is now. */
  | { ok: false; error: string; balanceCents?: number }

/** The plan on the two rows that carry the difference between a payment sent and the balance it met. */
export const PAYOUT_DIFFERENCE = "Payout difference"

/**
 * Records a payout already sent through PayPal: all the partner's payable
 * rows in that currency become paid under one payout. The sum and the update
 * share a transaction, so a row that turns payable meanwhile is in both or in
 * neither.
 *
 * `expectedCents` is the balance the admin saw. If it has changed, nothing is
 * recorded, unless `sent` says that amount has already gone out. Then the
 * payout is recorded as sent, and the difference goes on two rows that net to
 * nothing: one in the payout, so its rows add up to what was paid, and its
 * opposite left payable, so the next payout is smaller or larger by it.
 *
 * `fileAt` says the payout is the partner's payment in the PayPal file made then, which is marked recorded with it.
 * Nothing is recorded unless that payment is still waiting, at this amount: so not a second time.
 */
export async function recordPayout(
  env: Env,
  partnerId: number,
  currency: string,
  paypalRef: string,
  createdBy: string,
  expectedCents: number | null = null,
  sent = false,
  fileAt: string | null = null,
): Promise<PayoutResult> {
  const db = env.DB!
  const id = `po_${crypto.randomUUID().replace(/-/g, "")}`
  const stamp = now()
  const balance =
    "SELECT SUM(amount_cents) FROM commissions WHERE partner_id = ?2 AND currency = ?3 AND state = 'payable'"
  // The rows hang off one of the partner's sales as adjustments. A pair nets
  // to nothing, so the sale's own total is as it was.
  const difference = (sign: "" | "-", state: "paid" | "payable") =>
    db
      .prepare(
        `WITH m AS (
           SELECT c.*, (SELECT COUNT(*) FROM commissions a WHERE a.parent_id = c.id) AS n
           FROM commissions c WHERE c.partner_id = ?2 AND c.currency = ?3 AND c.parent_id IS NULL
           ORDER BY c.payout_id IS ?1 DESC, c.paid_at DESC, c.id LIMIT 1
         ),
         d AS (
           SELECT amount_cents - coalesce((SELECT SUM(amount_cents) FROM commissions WHERE payout_id = ?1), 0) AS cents
           FROM payouts WHERE id = ?1
         )
         INSERT INTO commissions (id, parent_id, product, partner_id, code, plan, customer_ref,
           basis_cents, rate_bps, currency, earned_cents, amount_cents, paid_at, window_at, payable_at, state,
           payout_id, created_at, updated_at)
         SELECT m.id || ':adj:' || (m.n + 1), m.id, m.product, m.partner_id, m.code, '${PAYOUT_DIFFERENCE}',
           m.customer_ref, 0, m.rate_bps, m.currency, ${sign}d.cents, ${sign}d.cents, ?4, m.window_at, ?4, '${state}',
           ${state === "paid" ? "?1" : "NULL"}, ?4, ?4
         FROM m, d WHERE d.cents <> 0`,
      )
      .bind(id, partnerId, currency, stamp)
  let insert: D1Result<{ amount_cents: number }>
  try {
    ;[insert] = await db.batch<{ amount_cents: number }>([
      db
        .prepare(
          sent
            ? // Any amount: the money has gone. It needs a sale to hang a difference on.
              `INSERT INTO payouts (id, partner_id, amount_cents, currency, paypal_ref, paid_at, created_by)
               SELECT ?1, ?2, ?8, ?3, ?4, ?5, ?6 WHERE ?7 IS NOT NULL AND ?8 > 0
                 AND EXISTS (SELECT 1 FROM commissions WHERE partner_id = ?2 AND currency = ?3 AND parent_id IS NULL)
                 AND (?9 IS NULL OR ${FILE_ROW.waiting("?8")})
               RETURNING amount_cents`
            : `INSERT INTO payouts (id, partner_id, amount_cents, currency, paypal_ref, paid_at, created_by)
               SELECT ?1, ?2, total, ?3, ?4, ?5, ?6 FROM (${balance.replace("SUM(amount_cents)", "SUM(amount_cents) AS total")})
               WHERE total >= ?7 AND (?8 IS NULL OR total = ?8) AND (?9 IS NULL OR ${FILE_ROW.waiting("total")})
               RETURNING amount_cents`,
        )
        .bind(id, partnerId, currency, paypalRef, stamp, createdBy, minimumPayout(currency), expectedCents, fileAt),
      db
        .prepare(
          `UPDATE commissions SET state = 'paid', payout_id = ?1, updated_at = ?2
           WHERE partner_id = ?3 AND currency = ?4 AND state = 'payable' AND EXISTS (SELECT 1 FROM payouts WHERE id = ?1)`,
        )
        .bind(id, stamp, partnerId, currency),
      ...(fileAt ? [db.prepare(FILE_ROW.paid).bind(id, partnerId, currency, fileAt)] : []),
      // The payable row first: once the paid one is in, the payout's rows add up and the difference reads as none.
      ...(sent ? [difference("-", "payable"), difference("", "paid")] : []),
    ])
  } catch (err) {
    // The index on the reference refuses a second payout for one PayPal transaction.
    if (isUniqueViolation(err)) {
      return { ok: false, error: `A payout with PayPal reference ${paypalRef} is already recorded.` }
    }
    throw err
  }
  const payout = insert!.results[0]
  if (!payout) {
    if (fileAt) {
      const waiting = await waitingCents(env, partnerId, currency, fileAt)
      if (waiting === null) {
        return {
          ok: false,
          error:
            "That payment from the file is already recorded, or the file was forgotten. Nothing was recorded this time. Check the page.",
        }
      }
      if (waiting !== expectedCents) {
        return {
          ok: false,
          error: "That isn't the amount of the payment in the file. Reload and check before recording.",
        }
      }
    }
    if (sent) return { ok: false, error: "There is no amount to record, or the partner has no sales in that currency." }
    if (expectedCents === null) return { ok: false, error: "The payable balance is below the minimum payout." }
    const row = await db
      .prepare(
        "SELECT SUM(amount_cents) AS total FROM commissions WHERE partner_id = ? AND currency = ? AND state = 'payable'",
      )
      .bind(partnerId, currency)
      .first<{ total: number | null }>()
    const balanceCents = row?.total ?? 0
    return {
      ok: false,
      error:
        "The payable balance changed since the page loaded, or is below the minimum payout. Reload and check before recording.",
      ...(balanceCents !== expectedCents && { balanceCents }),
    }
  }
  return { ok: true, id, amountCents: payout.amount_cents }
}
