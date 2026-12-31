/**
 * The commission ledger: recording sales, reconciling refunds and disputes,
 * the daily sweep, and payouts.
 */

import { productConfig, productIds, program, type TermsConfig } from "./config"
import { isUniqueViolation, type D1Database, type D1PreparedStatement } from "./d1"
import type { Env, Product } from "./env"
import { currencyDigits } from "./money"
import { foldEmail } from "./partner-fields"
import { inOpenFile, isWaiting, waitingCents } from "./paypal-file"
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
  /** 0 on a sale that earned a fixed amount. */
  rate_bps: number
  /** For the whole sale, repeated on each of its rows. Null: it earned a rate. */
  fixed_cents: number | null
  currency: string
  earned_cents: number
  amount_cents: number
  paid_at: string
  window_at: string
  /** The product's window when the sale was recorded. Null: no limit, or it went by payments. */
  window_months: number | null
  /** The product's `payments` when the sale was recorded. Null: it went by months. */
  window_payments: number | null
  payable_at: string
  state: "held" | "payable" | "paid" | "reversed"
  /**
   * refund, dispute, self_referral or outside_window. A paid row can carry outside_window: an
   * adjustment row takes the money back.
   */
  reversed_reason: string | null
  payout_id: string | null
  created_at: string
  updated_at: string
}

interface CodeOwner {
  code: string
  partner_id: number
  /** Set by an admin; see payOn. */
  own_rate_bps: number | null
  /** The same, in the sale's currency. */
  own_cents: number | null
  status: "pending" | "active" | "disabled"
  email: string
  paypal_email: string | null
}

/** Used when the config sets no minimumPayout. */
const DEFAULT_MINIMUM_PAYOUT = 25

/** In the currency's smallest unit. The same number of whole units applies to every currency. */
export const minimumPayout = (currency: string) =>
  (program().minimumPayout ?? DEFAULT_MINIMUM_PAYOUT) * 10 ** currencyDigits(currency)

/**
 * Slack at the end of the window. Window ends are normally billing period starts and line up
 * exactly, but a sale with no period is dated when it was paid, slightly later, which would let a
 * 13th monthly payment in. Half a day covers that and is shorter than any billing period.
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

/** Refunds and disputes don't change a sale reversed for one of these. */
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
  /** The code came from client_reference_id, which a site may use for an id of its own. */
  codeFromReference?: boolean
  plan: string
  /** Stripe customer id; the window is per customer. */
  customerRef: string | null
  chargeId: string | null
  paymentIntent: string | null
  /** Looks up the payments when the event doesn't name one. Only called for a sale that earns. */
  findPayments?: () => Promise<Payment[]>
  /** What the customer paid, tax included. */
  chargedCents: number
  basisCents: number
  currency: string
  paidAt: string
  /**
   * Start of the billing period paid for. The window is measured from it, because a late first
   * payment would otherwise push the window past the 13th billing date.
   */
  windowAt: string
  /** Compared with the partner's emails to catch self-referral; never stored. */
  customerEmail: string | null
  /** The promotion code that credited the partner, as typed. Absent when a link did. */
  promotionCode?: string | null
  /** The invoice starts no billing period: it is for an added seat, a change of plan or the like. */
  betweenPeriods?: boolean
}

/**
 * Whether the code belongs to an active partner. With `current`, it has to be their live main code,
 * not one they have replaced or a campaign's.
 */
export async function isActivePartnerCode(env: Env, code: string, current = false): Promise<boolean> {
  const owner = await env
    .DB!.prepare(
      "SELECT p.status, c.disabled_at, c.campaign FROM codes c JOIN partners p ON p.id = c.partner_id WHERE c.code = ?",
    )
    .bind(code)
    .first<{ status: string; disabled_at: string | null; campaign: string | null }>()
  return owner?.status === "active" && !(current && (owner.disabled_at !== null || owner.campaign !== null))
}

/** Whether a code is or was a partner's, whatever has become of them. */
export const isPartnerCode = async (env: Env, code: string): Promise<boolean> =>
  (await env.DB!.prepare("SELECT 1 FROM codes WHERE code = ?").bind(code).first()) !== null

/** Who a sale is credited to, and the promotion code that did it, if one did. */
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

/** Whether `campaign` is a campaign of the partner whose main code is, or was, `main`. */
export async function isCampaignOf(env: Env, main: string, campaign: string): Promise<boolean> {
  const found = await env
    .DB!.prepare(
      `SELECT 1 FROM codes m JOIN codes c ON c.partner_id = m.partner_id
       WHERE m.code = ? AND m.campaign IS NULL AND c.code = ? AND c.campaign IS NOT NULL`,
    )
    .bind(main, campaign)
    .first()
  return found !== null
}

/** Credits a subscription's later invoices to the partner whose promotion code was on the first. */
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

/** For a first invoice that, read again, no longer carries a partner's code. */
export async function dropPromotionCredit(env: Env, product: Product, subscription: string): Promise<void> {
  await env
    .DB!.prepare("DELETE FROM promotion_credits WHERE product = ? AND subscription = ?")
    .bind(product, subscription)
    .run()
}

/** Returned even if the partner is disabled, so the sale isn't credited to someone else. */
export async function promotionCredit(env: Env, product: Product, subscription: string): Promise<Credit | null> {
  const kept = await env
    .DB!.prepare("SELECT code, promotion_code FROM promotion_credits WHERE product = ? AND subscription = ?")
    .bind(product, subscription)
    .first<{ code: string; promotion_code: string }>()
  return kept && { code: kept.code, promotionCode: kept.promotion_code }
}

/**
 * Lists a sale that couldn't be credited, for the admin page and the weekly summary. Never throws,
 * so it can't fail the webhook.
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
        // Skip a sale already in the ledger: another product's endpoint may have recorded it.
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
 * Takes a sale off the unrecorded list. With `product`, only that endpoint's own note is removed.
 * Never throws.
 *
 * Each delivery clears its endpoint's note and writes it again if the sale is still refused.
 * Recording a sale clears the note whichever endpoint left it.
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
  | "recorded"
  | "self_referral"
  | "duplicate"
  | "unknown_code"
  | "inactive_partner"
  | "outside_window"
  | "no_program"
  | "no_amount"
  | "between_periods"

export interface Pay {
  rateBps: number
  /** For the whole sale, in place of the rate. */
  fixedCents: number | null
}

/**
 * What a sale in `currency` pays, or null if the product has no amount for that currency. A
 * partner's own rate or amount counts only while the product pays that way.
 */
export function payOn(
  terms: TermsConfig,
  currency: string,
  own: { rateBps?: number | null; cents?: number | null } = {},
): Pay | null {
  if (terms.amounts === undefined) return { rateBps: own.rateBps ?? terms.rateBps!, fixedCents: null }
  if (!Object.hasOwn(terms.amounts, currency)) return null
  return { rateBps: 0, fixedCents: own.cents ?? terms.amounts[currency]! }
}

export const BETWEEN_PERIODS_REASON =
  "it starts no billing period: it is for a change or an extra between renewals, which these terms do not count as a payment"

/**
 * Whether an invoice between renewals earns nothing. An added seat for a few cents would otherwise
 * earn a whole fixed amount, or use up the customer's one payment.
 */
export const passesOver = (sale: Sale, terms: TermsConfig): boolean =>
  sale.betweenPeriods === true && (terms.amounts !== undefined || terms.payments !== undefined)

export const noAmountReason = (currency: string) =>
  `it was paid in ${currency.toUpperCase()}, and the product's amounts in the config have none for that currency`

/** The rows of one sale: its id, then "<id>:pay:<n>" for further payments. (";" sorts right after ":".) */
const SALE_ROWS_SQL = "(id = ?1 OR (id > ?1 || ':pay:' AND id < ?1 || ':pay;')) AND parent_id IS NULL"

/** "in_1" for both "in_1" and "in_1:pay:2". */
const SALE_OF_ROW = "CASE WHEN instr(id, ':pay:') > 0 THEN substr(id, 1, instr(id, ':pay:') - 1) ELSE id END"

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
export interface Worth extends Pay {
  payableAt: string
  parts: { payment: Payment; basisCents: number; earnedCents: number }[]
}

/**
 * Works out a sale's commission without storing it. Test referrals use this too, so they show what
 * a real sale would earn.
 */
export async function worthOf(sale: Sale, terms: TermsConfig, pay: Pay): Promise<Worth> {
  const payments = (await sale.findPayments?.()) ?? [
    { paymentIntent: sale.paymentIntent, chargeId: sale.chargeId, amount: sale.chargedCents },
  ]
  // In a fixed order, so two deliveries at once give each payment the same id.
  const order = (p: Payment) => p.paymentIntent ?? p.chargeId ?? ""
  payments.sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0))

  const weights = payments.map((p) => p.amount)
  const bases = split(sale.basisCents, weights)
  const earnings = split(pay.fixedCents ?? commissionOn(sale.basisCents, pay.rateBps), weights)
  return {
    ...pay,
    payableAt: new Date(new Date(sale.paidAt).getTime() + terms.holdDays * DAY_MS).toISOString(),
    parts: payments.map((payment, i) => ({ payment, basisCents: bases[i], earnedCents: earnings[i] })),
  }
}

/**
 * Records a sale, with one row per payment. An invoice paid in several payments gets several rows,
 * so a refund of one payment only affects its share.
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
        `SELECT c.code, c.partner_id, p.status, p.email, p.paypal_email, r.rate_bps AS own_rate_bps, a.cents AS own_cents
         FROM codes c JOIN partners p ON p.id = c.partner_id
           LEFT JOIN partner_rates r ON r.partner_id = c.partner_id AND r.product = ?2
           LEFT JOIN partner_amounts a ON a.partner_id = c.partner_id AND a.product = ?2 AND a.currency = ?3
         WHERE c.code = ?1`,
      )
      .bind(sale.code, sale.product, sale.currency)
      .first<CodeOwner>(),
    db
      .prepare(`SELECT charge_id, payment_intent FROM commissions WHERE ${SALE_ROWS_SQL}`)
      .bind(sale.id)
      .all<{ charge_id: string | null; payment_intent: string | null }>(),
    sale.customerRef
      ? db
          .prepare(
            // Must order sales as closeWindow does.
            `SELECT MIN(window_at) AS first,
               COUNT(DISTINCT CASE WHEN window_at < ?3 OR (window_at = ?3 AND (paid_at < ?5 OR (paid_at = ?5 AND ${SALE_OF_ROW} < ?4)))
                 THEN ${SALE_OF_ROW} END) AS earlier
             FROM commissions WHERE product = ?1 AND customer_ref = ?2 AND parent_id IS NULL`,
          )
          .bind(sale.product, sale.customerRef, sale.windowAt, sale.id, sale.paidAt)
          .first<{ first: string | null; earlier: number }>()
      : null,
  ])

  // Reconcile duplicates too: the first delivery may have failed after the insert, or a refund may
  // have arrived since.
  if (existing.length) {
    const statements = existing.flatMap((r) => reconcileStatements(db, r.charge_id, r.payment_intent))
    if (statements.length) await db.batch(statements)
    await closeWindow(db, sale)
    return "duplicate"
  }
  if (!owner) {
    console.warn(`[partners] ${sale.product} sale ${sale.id} has unknown code "${sale.code}"; ignored`)
    // A code only exists once its partner is approved. Until then it is on their application.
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
  if (terms.months != null && first?.first && !insideWindow(first.first, sale.windowAt, terms.months)) {
    return "outside_window"
  }
  if (terms.payments !== undefined && first && first.earlier >= terms.payments) return "outside_window"
  // Before the currency check, which would tell the owner to add an amount.
  if (passesOver(sale, terms)) return "between_periods"
  const pay = payOn(terms, sale.currency, { rateBps: owner.own_rate_bps, cents: owner.own_cents })
  if (!pay) {
    console.warn(
      `[partners] ${sale.product} sale ${sale.id} is in ${sale.currency}, which has no fixed amount; ignored`,
    )
    await noteUnrecorded(
      env,
      sale.product,
      sale.id,
      `${noAmountReason(sale.currency)}. To record it, add one and deploy, then resend the event from Stripe`,
      sale.code,
    )
    return "no_amount"
  }

  const { rateBps, fixedCents, payableAt, parts } = await worthOf(sale, terms, pay)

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
             window_months, payable_at, state, reversed_reason, created_at, updated_at, promotion_code,
             fixed_cents, window_payments)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          terms.months ?? null,
          payableAt,
          state,
          reason,
          stamp,
          stamp,
          sale.promotionCode ?? null,
          fixedCents,
          terms.payments ?? null,
        ),
    ),
    ...parts.flatMap(({ payment }) => reconcileStatements(db, payment.chargeId, payment.paymentIntent)),
  ])

  await closeWindow(db, sale)
  if (insert.meta.changes === 0) return "duplicate"
  return selfReferral ? "self_referral" : "recorded"
}

/**
 * Reverses the customer's sales that fall outside the window, by months or by payments. Invoices
 * can arrive out of order, so the 13th may be recorded before the 1st shows where the window
 * starts. A sale already paid out gets an adjustment row instead.
 *
 * Runs after the sale is stored, so two recorded at once can't miss each other.
 */
async function closeWindow(db: D1Database, sale: Sale): Promise<void> {
  if (!sale.customerRef || productConfig(sale.product)?.sale !== "subscription") return
  const { results: sales } = await db
    .prepare(
      // Reversed sales are included: a refunded first payment is still the first. paid_at breaks
      // ties, since a renewal that opens with last period's usage shares that period's window_at.
      `SELECT id, ${SALE_OF_ROW} AS sale, window_at, window_months, window_payments, reversed_reason FROM commissions
       WHERE product = ? AND customer_ref = ? AND parent_id IS NULL ORDER BY window_at, paid_at, sale`,
    )
    .bind(sale.product, sale.customerRef)
    .all<{
      id: string
      sale: string
      window_at: string
      window_months: number | null
      window_payments: number | null
      reversed_reason: string | null
    }>()
  const start = sales[0]?.window_at
  // An invoice settled by several payments counts once.
  const order = [...new Set(sales.map((s) => s.sale))]
  // Each sale keeps the window it was recorded under. Sales already handled are skipped.
  const outside = sales.filter(
    (s) =>
      !OWN_REASONS.includes(s.reversed_reason ?? "") &&
      ((s.window_months !== null && !insideWindow(start!, s.window_at, s.window_months)) ||
        (s.window_payments !== null && order.indexOf(s.sale) >= s.window_payments)),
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

/** Stores what an event says about a charge and reconciles its commissions in one transaction. */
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
              // Newer wins. Events from the same second can arrive in either order, so a final
              // status beats an open one.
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
  /**
   * The second (unix) shared by the report and the failed refund. Null if the charge's amount is
   * what's missing.
   */
  at: number | null
}

/** A failed refund in the same second as charge `c`'s last report, so its refund total is a guess. */
const tiedFailure = (c: string) =>
  `EXISTS (SELECT 1 FROM refund_failures tf
     WHERE tf.charge_id = ${c}.id AND tf.failed_at = ${c}.refunded_at AND tf.created <= ${c}.refunded_at)`

/** True for commission row `m` while a charge it is on has a guessed refund total. */
const onUnclearCharge = (m: string) =>
  `EXISTS (SELECT 1 FROM charges uc
     WHERE (uc.id = ${m}.charge_id OR (uc.payment_intent IS NOT NULL AND uc.payment_intent = ${m}.payment_intent))
       AND ${tiedFailure("uc")})`

/**
 * Charges whose state is partly guessed (see TARGETS), to be checked with Stripe:
 * - a failed refund shares a second with the last report, which may or may not count it
 * - a dispute is open or lost and no event has given the charge's amount. One-time sales are
 * exempt, since the payment covers nothing else.
 *
 * With no charge named, returns the daily run's next batch, longest unasked first, and marks them
 * as asked. A charge Stripe can't answer for goes to the back of the queue.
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

/** A refund failed or was cancelled, so the commission comes back. */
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
 * CTEs for one charge, `ch`, and what of it was refunded and disputed. Open and lost disputes count;
 * inquiries (warning_*) and won or prevented disputes don't. Arguments are columns or bind parameters.
 */
const chargeCtes = (chargeId: string, paymentIntent: string) => `
  found AS (
    SELECT *, coalesce(id = ${chargeId}, 0) AS named FROM charges
    WHERE id = ${chargeId} OR (${paymentIntent} IS NOT NULL AND payment_intent = ${paymentIntent})
    -- The charge named, when there is one, over another charge on the same payment intent.
    ORDER BY named DESC, updated_at DESC LIMIT 1
  ),
  -- Refunds in Stripe's last reported total that have since failed or been
  -- cancelled. "later" failed after the report. "tied" failed in the same
  -- second and are assumed to be in the total if they fit. That is a guess,
  -- which settleRefundTotals (stripe/charges.ts) replaces with Stripe's own total.
  f AS (
    SELECT coalesce(SUM(CASE WHEN f.failed_at > found.refunded_at THEN f.amount END), 0) AS later,
      coalesce(SUM(CASE WHEN f.failed_at = found.refunded_at THEN f.amount END), 0) AS tied
    FROM found LEFT JOIN refund_failures f ON f.charge_id = found.id AND f.created <= found.refunded_at
  ),
  ch AS (
    SELECT found.id, found.payment_intent, found.amount,
      coalesce((SELECT SUM(d.amount) FROM disputes d
        WHERE d.charge_id = found.id AND d.status IN (${TAKING_DISPUTES_SQL})), 0) AS disputed,
      -- A tied failure larger than what is left of the total can't be in it.
      -- Kept between nothing and the whole charge, so no mix of reports can
      -- raise a commission above what the sale earned.
      max(0, min(coalesce(found.amount, found.amount_refunded), found.amount_refunded - f.later
        - CASE WHEN f.tied <= found.amount_refunded - f.later THEN f.tied ELSE 0 END)) AS refunded
    FROM found, f
  )`

/**
 * SQL for what was paid on `ch`. One payment can pay several invoices, so until the charge's amount
 * is known, it is what all the sales on it were paid. If that isn't known either, a dispute is taken
 * to be for the whole charge.
 */
const CHARGE_TOTAL = `coalesce(ch.amount,
        (SELECT CASE WHEN COUNT(*) = COUNT(p.charged_cents) THEN SUM(p.charged_cents) END FROM commissions p
          WHERE +p.parent_id IS NULL
            AND (p.charge_id = ch.id OR (ch.payment_intent IS NOT NULL AND p.payment_intent = ch.payment_intent))),
        ch.disputed)`

/** SQL that is true when all of a payment went back. A total of 0 isn't known: its dispute was won. */
const allBack = (back: string, total: string) => `(${total} > 0 AND ${back} >= ${total})`

/**
 * SQL that is true when the whole payment for sale `sale` went back, by refunds and disputes. Null
 * when no refund or dispute has named its charge. The commission can't tell: a small one rounds to
 * nothing while part of the payment is still kept.
 */
export const wentBack = (sale: string) =>
  `(WITH ${chargeCtes(`${sale}.charge_id`, `${sale}.payment_intent`)}
    SELECT ${allBack("back", "total")} FROM (SELECT ch.refunded + ch.disputed AS back, ${CHARGE_TOTAL} AS total FROM ch))`

/**
 * CTEs shared by the reconcile statements: the charge, and what each sale on it should earn now.
 * Refunds and disputes each take off their share.
 */
const TARGETS = `${chargeCtes("?1", "?2")},
  -- What went back, out of what was paid. A refunded part can be disputed as
  -- well, so together they can pass the total.
  s AS (
    SELECT m.id, m.earned_cents, ch.disputed, ch.refunded + ch.disputed AS back, ${CHARGE_TOTAL} AS total
    FROM commissions m JOIN ch ON m.charge_id = ch.id OR (ch.payment_intent IS NOT NULL AND m.payment_intent = ch.payment_intent)
    WHERE +m.parent_id IS NULL AND coalesce(m.reversed_reason, '') NOT IN (${OWN_REASONS_SQL})
  ),
  -- Multiplied before it is divided, so that an exact half isn't stored as slightly less and rounded down.
  e AS (
    SELECT s.*, CAST(round(CASE WHEN total > 0 THEN earned_cents * max(0, total - back) * 1.0 / total ELSE earned_cents END)
      AS INTEGER) AS earns
    FROM s
  ),
  t AS (
    SELECT id, earns, disputed,
      -- A sale that earned nothing (a 0% rate) is reversed only when all of its charge went back.
      CASE WHEN earns = 0 AND (earned_cents > 0 OR ${allBack("back", "total")})
        THEN CASE WHEN disputed > 0 THEN 'dispute' ELSE 'refund' END END AS reason
    FROM e
  )`

/**
 * Brings every sale on a charge in line with its refunds and disputes. Everything is recomputed
 * from the stored charge, so events can arrive in any order and more than once. Run the statements
 * in one batch.
 *
 * - Not paid out: the row's amount and state are updated. Earning nothing reverses it; earning
 * again returns it to held, or to payable if the hold is over.
 * - Paid out: the difference goes on an adjustment row, '<id>:adj:<n>'. It is payable at once,
 * because a held clawback would be missed by a payout made before the next sweep.
 * - Refund total a guess (see unclearRefundTotals): payable rows go back to held until Stripe's own
 * total is stored.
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
  /**
   * balanceCents is set when the balance isn't the one expected: what it is now. `later` has what the
   * partner has been paid since it was read.
   */
  | { ok: false; error: string; balanceCents?: number; later?: LaterPayout[] }

export interface LaterPayout {
  cents: number
  ref: string
}

/** As SQLite's lower(), which the index on references uses: only A to Z. */
export const foldRef = (ref: string) => ref.replace(/[A-Z]/g, (c) => c.toLowerCase())

/**
 * The last payout there is, by rowid. Read it before the balances, so that no payout is missed
 * between the two, and give it to recordPayouts as `seen`.
 */
export async function lastPayout(env: Env): Promise<number> {
  const row = await env.DB!.prepare("SELECT coalesce(MAX(rowid), 0) AS last FROM payouts").first<{ last: number }>()
  return row!.last
}

/** lastPayout, from a form. Null if it didn't say. */
export const readSeen = (value: string): number | null => (/^\d+$/.test(value) ? Number(value) : null)

/** The payouts to these partners in a currency since then, by partner. */
export async function paidSince(
  env: Env,
  seen: number | null,
  currency: string,
  partnerIds: number[],
): Promise<Map<number, LaterPayout[]>> {
  const paid = new Map<number, LaterPayout[]>()
  if (seen === null) return paid
  const { results } = await env
    .DB!.prepare(
      `SELECT partner_id AS id, amount_cents AS cents, paypal_ref AS ref FROM payouts
       WHERE rowid > ? AND currency = ? AND partner_id IN (SELECT value FROM json_each(?)) ORDER BY rowid`,
    )
    .bind(seen, currency, JSON.stringify(partnerIds))
    .all<{ id: number; cents: number; ref: string }>()
  for (const { id, cents, ref } of results) paid.set(id, [...(paid.get(id) ?? []), { cents, ref }])
  return paid
}

/** The plan on the two rows that record a payment differing from the balance. */
export const PAYOUT_DIFFERENCE = "Payout difference"

/**
 * SQL that is true when a balance is a partner's last, so the minimum doesn't apply: they are
 * disabled, so no new sale will add to it, and nothing in the currency is still held. Arguments are
 * columns or bind parameters.
 */
export const isFinalBalance = (partnerId: string, currency: string) =>
  `(EXISTS (SELECT 1 FROM partners fp WHERE fp.id = ${partnerId} AND fp.status = 'disabled')
    AND NOT EXISTS (SELECT 1 FROM commissions fc WHERE fc.partner_id = ${partnerId} AND fc.currency = ${currency} AND fc.state = 'held'))`

/** A payment to record. Null cents is whatever the balance is. */
export interface PartnerPayment {
  partnerId: number
  cents: number | null
  /** PayPal's transaction id, or what else names it. No two payouts have the same. */
  ref: string
}

interface PaymentOptions {
  currency: string
  createdBy: string
  /** The money has gone, so the payments are recorded even where the balance is different. */
  sent?: boolean
  /** When the PayPal file that the payments are in was made. */
  fileAt?: string | null
  /** The last payout, by rowid, when the balances were read. A partner paid since is refused. */
  seen?: number | null
  /** An id for these payments together. Once they are recorded under it, nothing else is. */
  batch?: string | null
  /** Set to have an email to each partner wait to be sent (payout-emails.ts), and whether it says PayPal. */
  email?: { paypal: boolean } | null
}

export type Recorded = { id: string; partnerId: number; amountCents: number }

/** The payments, as a table. `?1` is their JSON. */
const PAYMENTS = `i AS (SELECT value ->> 'id' AS id, value ->> 'partnerId' AS partner_id, value ->> 'cents' AS cents,
    value ->> 'ref' AS ref FROM json_each(?1))`

/** SQL for the payout, among those just recorded, of a row's partner. */
const payoutOf = (row: string) =>
  `(SELECT po.id FROM payouts po WHERE po.partner_id = ${row}.partner_id AND po.id IN (SELECT id FROM i))`

/**
 * Records payments already made, one to a partner, marking all of each partner's payable rows in
 * that currency paid. It is all of them or none, in one transaction: "changed" if any can't be
 * recorded, and "used" if a reference is already a payout's, or the batch is recorded.
 *
 * Without `sent`, each balance has to be the payment's cents, at least the minimum, and not in an open
 * PayPal file, which would pay it a second time. With it, a
 * difference goes on two rows that cancel out: one in this payout, so its rows add up, and its
 * opposite left payable, so the next payout corrects it.
 *
 * With `seen`, a balance is refused if the partner has been paid in that currency since, as it is
 * then another one, even at the same amount.
 *
 * With `fileAt`, each has to be waiting in that file at this amount, so none is recorded twice.
 */
export async function recordPayouts(
  env: Env,
  payments: PartnerPayment[],
  { currency, createdBy, sent = false, fileAt = null, seen = null, batch = null, email = null }: PaymentOptions,
): Promise<Recorded[] | "changed" | "used"> {
  const db = env.DB!
  const stamp = now()
  const items = JSON.stringify(payments.map((p) => ({ ...p, id: `po_${crypto.randomUUID().replace(/-/g, "")}` })))
  const amount = sent ? "b.cents" : "b.total"
  // Any amount, once sent, but it needs a sale to hang a difference on.
  const allowed = sent
    ? "b.cents > 0 AND EXISTS (SELECT 1 FROM commissions c WHERE c.partner_id = b.partner_id AND c.currency = ?2 AND c.parent_id IS NULL)"
    : `b.total >= CASE WHEN ${isFinalBalance("b.partner_id", "?2")} THEN 1 ELSE ?5 END AND (b.cents IS NULL OR b.total = b.cents)
         AND (?6 IS NOT NULL OR NOT ${inOpenFile("b.partner_id", "?2")})`
  // Both rows hang off one of the partner's sales, one in the payout if there is one. They cancel
  // out, so its total is unchanged.
  const difference = (sign: "" | "-", state: "paid" | "payable") =>
    db
      .prepare(
        `WITH ${PAYMENTS},
         d AS (
           SELECT po.id AS payout,
             po.amount_cents - coalesce((SELECT SUM(amount_cents) FROM commissions WHERE payout_id = po.id), 0) AS cents,
             coalesce(
               (SELECT c.id FROM commissions c WHERE c.payout_id = po.id AND c.parent_id IS NULL
                 ORDER BY c.paid_at DESC, c.id LIMIT 1),
               (SELECT c.id FROM commissions c WHERE c.partner_id = po.partner_id AND c.currency = ?2 AND c.parent_id IS NULL
                 ORDER BY c.paid_at DESC, c.id LIMIT 1)) AS sale
           FROM i CROSS JOIN payouts po ON po.id = i.id
         )
         INSERT INTO commissions (id, parent_id, product, partner_id, code, plan, customer_ref,
           basis_cents, rate_bps, currency, earned_cents, amount_cents, paid_at, window_at, payable_at, state,
           payout_id, created_at, updated_at)
         SELECT m.id || ':adj:' || ((SELECT COUNT(*) FROM commissions a WHERE a.parent_id = m.id) + 1), m.id, m.product,
           m.partner_id, m.code, '${PAYOUT_DIFFERENCE}', m.customer_ref, 0, m.rate_bps, m.currency,
           ${sign}d.cents, ${sign}d.cents, ?3, m.window_at, ?3, '${state}', ${state === "paid" ? "d.payout" : "NULL"}, ?3, ?3
         FROM d CROSS JOIN commissions m ON m.id = d.sale WHERE d.cents <> 0`,
      )
      .bind(items, currency, stamp)
  try {
    const [insert] = await db.batch<{ id: string; partner_id: number; amount_cents: number }>([
      db
        .prepare(
          `WITH ${PAYMENTS},
           b AS (
             SELECT i.*, (SELECT SUM(amount_cents) FROM commissions
               WHERE partner_id = i.partner_id AND currency = ?2 AND state = 'payable') AS total
             FROM i
           ),
           v AS (
             SELECT b.id, b.partner_id, b.ref, ${amount} AS amount, ${allowed}
               AND (?6 IS NULL OR ${isWaiting({ partnerId: "b.partner_id", currency: "?2", at: "?6", amount })})
               AND (?7 IS NULL OR NOT EXISTS (SELECT 1 FROM payouts later
                 WHERE later.partner_id = b.partner_id AND later.currency = ?2 AND later.rowid > ?7)) AS ok
             FROM b
           )
           INSERT INTO payouts (id, partner_id, amount_cents, currency, paypal_ref, paid_at, created_by)
           SELECT id, partner_id, amount, ?2, ref, ?3, ?4 FROM v WHERE NOT EXISTS (SELECT 1 FROM v WHERE ok IS NOT TRUE)
           RETURNING id, partner_id, amount_cents`,
        )
        .bind(items, currency, stamp, createdBy, minimumPayout(currency), fileAt, seen),
      // Not UPDATE ... FROM, for which SQLite reads every payment again for each row.
      db
        .prepare(
          `WITH ${PAYMENTS}
           UPDATE commissions SET state = 'paid', updated_at = ?3, payout_id = ${payoutOf("commissions")}
           WHERE id IN (SELECT c.id FROM i CROSS JOIN payouts po ON po.id = i.id
             CROSS JOIN commissions c ON c.partner_id = po.partner_id AND c.currency = ?2 AND c.state = 'payable')`,
        )
        .bind(items, currency, stamp),
      ...(fileAt
        ? [
            db
              .prepare(
                `WITH ${PAYMENTS}
                 UPDATE paypal_file_rows SET payout_id = ${payoutOf("paypal_file_rows")}
                 WHERE currency = ?2 AND made_at = ?3 AND payout_id IS NULL
                   AND partner_id IN (SELECT po.partner_id FROM i CROSS JOIN payouts po ON po.id = i.id)`,
              )
              .bind(items, currency, fileAt),
          ]
        : []),
      // Payable row first: after the paid one is in, the difference would compute as zero.
      ...(sent ? [difference("-", "payable"), difference("", "paid")] : []),
      ...(batch
        ? [
            db
              .prepare(
                `WITH ${PAYMENTS} INSERT INTO payout_batches (id, recorded_at)
                 SELECT ?2, ?3 WHERE EXISTS (SELECT 1 FROM i CROSS JOIN payouts po ON po.id = i.id)`,
              )
              .bind(items, batch, stamp),
          ]
        : []),
      ...(email
        ? [
            db
              .prepare(
                `WITH ${PAYMENTS}
                 INSERT INTO payout_emails (payout_id, paypal, paypal_email)
                 SELECT po.id, ?2, (SELECT f.paypal_email FROM paypal_file_rows f WHERE f.partner_id = po.partner_id
                   AND f.currency = po.currency AND f.payout_id = po.id)
                 FROM i CROSS JOIN payouts po ON po.id = i.id`,
              )
              .bind(items, email.paypal ? 1 : 0),
          ]
        : []),
    ])
    const { results } = insert!
    if (!results.length) return "changed"
    return results.map((r) => ({ id: r.id, partnerId: r.partner_id, amountCents: r.amount_cents }))
  } catch (err) {
    // The index on the reference refuses a second payout for one PayPal transaction, and the batch's
    // key a second recording of it.
    if (isUniqueViolation(err)) return "used"
    throw err
  }
}

/**
 * Records one payment, as recordPayouts does, and says why if it can't. `expectedCents` is the
 * balance the admin saw. `sent` says the money has gone. `fileAt` marks it as the partner's payment
 * in the PayPal file made then.
 * `seen` is as in recordPayouts.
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
  seen: number | null = null,
): Promise<PayoutResult> {
  const recorded = await recordPayouts(env, [{ partnerId, cents: expectedCents, ref: paypalRef }], {
    currency,
    createdBy,
    sent,
    fileAt,
    seen,
  })
  if (recorded === "used")
    return { ok: false, error: `A payout with PayPal reference ${paypalRef} is already recorded.` }
  if (recorded !== "changed") return { ok: true, id: recorded[0]!.id, amountCents: recorded[0]!.amountCents }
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
  const later = (await paidSince(env, seen, currency, [partnerId])).get(partnerId)
  if (!sent && !fileAt && (await waitingCents(env, partnerId, currency)) !== null) {
    return {
      ok: false,
      error:
        "This partner has a payment in the open PayPal file, which would pay them again. If that is the payment you sent, record it from its row on the Payouts page. If you have paid them separately, record it on the partner's page.",
      ...(later && { later }),
    }
  }
  if (sent) return { ok: false, error: "There is no amount to record, or the partner has no sales in that currency." }
  if (expectedCents === null) return { ok: false, error: "The payable balance is below the minimum payout." }
  const row = await env
    .DB!.prepare(
      "SELECT SUM(amount_cents) AS total FROM commissions WHERE partner_id = ? AND currency = ? AND state = 'payable'",
    )
    .bind(partnerId, currency)
    .first<{ total: number | null }>()
  const balanceCents = row?.total ?? 0
  return {
    ok: false,
    error:
      "The payable balance changed since the page loaded, or is below the minimum payout. Reload and check before recording. If you have already sent the money, record it on the partner's page.",
    ...((balanceCents !== expectedCents || later) && { balanceCents }),
    ...(later && { later }),
  }
}
