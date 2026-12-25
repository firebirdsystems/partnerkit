/**
 * Partner queries shared by the portal, its CSV exports, the JSON feed and the
 * admin, plus login links and access revocation. What a partner sees of their
 * ledger is read here, so every surface shows the same fields and none shows a
 * customer: no customer ref, no Stripe ids, and a row is named by its random public_id.
 */

import { sendEmail, type Message } from "./email"
import { offeredProducts, program, type ProductConfig } from "./config"
import type { D1Database, D1PreparedStatement } from "./d1"
import type { Env, Product } from "./env"
import { newToken } from "./tokens"

/** A partners row, as schema/0001_init.sql defines it. */
export interface PartnerRow {
  id: number
  name: string
  email: string
  paypal_email: string | null
  paypal_changed_at: string | null
  paypal_previous_email: string | null
  status: "pending" | "active" | "disabled"
  notes: string | null
  /** The code asked for on the application form. A hint for approval; it is not reserved. */
  requested_code: string | null
  created_at: string
  approved_at: string | null
}

/**
 * SQL column `requested_clash` for a partners row aliased `p`. For an application
 * not approved (pending or declined): 'taken' if its requested code exists (live or retired), 'shared'
 * if another pending application asked for it too. NULL otherwise.
 */
export const REQUESTED_CLASH = `CASE WHEN p.approved_at IS NULL AND p.requested_code IS NOT NULL THEN
    CASE WHEN EXISTS (SELECT 1 FROM codes WHERE code = p.requested_code) THEN 'taken'
         WHEN EXISTS (SELECT 1 FROM partners o WHERE o.status = 'pending' AND o.requested_code = p.requested_code AND o.id <> p.id) THEN 'shared'
    END
  END AS requested_clash`

/** The signed-in partner and the hash of their session. No admin notes or bookkeeping. */
export type SessionPartner = Pick<PartnerRow, "id" | "name" | "email" | "paypal_email"> & { session: string }

/**
 * SQL that is true while the session is unexpired and its partner active.
 * Each argument is a bind parameter, like "?2". Writes for a signed-in partner
 * include it, because the session can be revoked after the request was let in.
 */
export const liveSession = (hash: string, partnerId: string, at: string) =>
  `EXISTS (SELECT 1 FROM sessions ls JOIN partners lp ON lp.id = ls.partner_id
     WHERE ls.token_hash = ${hash} AND ls.partner_id = ${partnerId} AND ls.expires_at > ${at} AND lp.status = 'active')`

export interface Terms {
  product: Product
  rate_bps: number
  months: number | null
  hold_days: number
}

async function ownRates(env: Env, partnerId: number): Promise<Map<Product, number>> {
  const { results } = await env
    .DB!.prepare("SELECT product, rate_bps FROM partner_rates WHERE partner_id = ?")
    .bind(partnerId)
    .all<{ product: Product; rate_bps: number }>()
  return new Map(results.map((r) => [r.product, r.rate_bps]))
}

const termsOf = (id: Product, p: ProductConfig, own: Map<Product, number>): Terms => ({
  product: id,
  rate_bps: own.get(id) ?? p.terms.rateBps,
  months: p.terms.months,
  hold_days: p.terms.holdDays,
})

/** The partner's terms on each offered product: the config's, at their own rate where the admin set one. */
export async function termsFor(env: Env, partnerId: number): Promise<Terms[]> {
  const own = await ownRates(env, partnerId)
  return offeredProducts().map(([id, p]) => termsOf(id, p, own))
}

export interface Totals {
  /** New customers: those whose first commissioned sale falls in the period. */
  referrals: number
  /** Sales (not adjustments) still earning. */
  paid_sales: number
  /** What those sales earn now, after refunds and clawbacks. */
  earned: number
  /** Paid out in the period (lifetime: ever). */
  paid_out: number
}

export interface ProductSummary {
  product: Product
  currency: string
  lifetime: Totals
  month: Totals
  held: number
  payable: number
  /**
   * The part of `earned` that came from renewals: a customer's payments after their first sale
   * that wasn't reversed. The rest came from new customers. A refund counts with the payment it took from.
   */
  renewals: { lifetime: number; month: number }
}

/**
 * SQL for the sale a commission row `c` belongs to. An adjustment belongs to the sale it adjusts, and
 * an invoice settled by several payments, which has a row for each (see recordSale), is one sale.
 */
const saleOf = (c: string) => {
  const row = `coalesce(${c}.parent_id, ${c}.id)`
  return `CASE WHEN instr(${row}, ':pay:') > 0 THEN substr(${row}, 1, instr(${row}, ':pay:') - 1) ELSE ${row} END`
}

/**
 * Totals per product and currency: lifetime, since monthStart, and current
 * balances. Self-referrals are excluded; the referrals list still shows them, reversed.
 */
export async function summaryFor(env: Env, partnerId: number, monthStart: string): Promise<ProductSummary[]> {
  const { results } = await env
    .DB!.prepare(
      `WITH m AS (
         SELECT c.*, po.paid_at AS payout_at,
           ${saleOf("c")} AS sale,
           -- When that sale was paid. An adjustment has its own, later, paid_at.
           coalesce(r.paid_at, c.paid_at) AS sale_at,
           -- A sale that stood: not reversed, and not refunded in full after it
           -- was paid out (that reversal is a separate adjustment row, so the
           -- sale's net is its amount plus its adjustments). A sale that earned
           -- nothing to begin with (a 0% rate) stands unless reversed.
           c.parent_id IS NULL AND c.state <> 'reversed' AND c.reversed_reason IS NOT 'outside_window'
             AND (c.earned_cents = 0 OR c.amount_cents + coalesce(
             (SELECT SUM(a.amount_cents) FROM commissions a WHERE a.parent_id = c.id AND a.state <> 'reversed'), 0) > 0) AS stood
         FROM commissions c LEFT JOIN payouts po ON po.id = c.payout_id
           LEFT JOIN commissions r ON r.id = c.parent_id
         WHERE c.partner_id = ?1 AND c.reversed_reason IS NOT 'self_referral'
       ),
       firsts AS (
         -- A customer counts from their first sale that stood: one refunded in
         -- full (or lost to a dispute) isn't a paying customer.
         SELECT product, currency, MIN(paid_at) AS first FROM m WHERE stood
         GROUP BY product, currency, coalesce(customer_ref, sale)
       ),
       marked AS (
         -- A renewal is a row of any sale after the customer's first that wasn't reversed.
         -- A sale paid out is never reversed (a clawback is a row of its own), so what a
         -- past month showed as new or renewed doesn't change when one is taken back later.
         -- Two sales can be paid in the same second: the sale's id settles which was first.
         -- Only sales are looked at: a payout difference can hang off a reversed one.
         SELECT m.*, sale_at || ' ' || sale > MIN(CASE WHEN parent_id IS NULL AND state <> 'reversed' THEN sale_at || ' ' || sale END)
           OVER (PARTITION BY product, currency, coalesce(customer_ref, sale)) AS renewal
         FROM m
       )
       SELECT product, currency,
         (SELECT COUNT(*) FROM firsts f WHERE f.product = m.product AND f.currency = m.currency) AS referrals,
         (SELECT COUNT(*) FROM firsts f WHERE f.product = m.product AND f.currency = m.currency AND f.first >= ?2) AS referrals_month,
         COUNT(DISTINCT CASE WHEN stood THEN sale END) AS paid_sales,
         COUNT(DISTINCT CASE WHEN stood AND paid_at >= ?2 THEN sale END) AS paid_sales_month,
         SUM(CASE WHEN state <> 'reversed' THEN amount_cents ELSE 0 END) AS earned,
         SUM(CASE WHEN state <> 'reversed' AND paid_at >= ?2 THEN amount_cents ELSE 0 END) AS earned_month,
         SUM(CASE WHEN state = 'paid' THEN amount_cents ELSE 0 END) AS paid_out,
         SUM(CASE WHEN state = 'paid' AND payout_at >= ?2 THEN amount_cents ELSE 0 END) AS paid_out_month,
         SUM(CASE WHEN state = 'held' THEN amount_cents ELSE 0 END) AS held,
         SUM(CASE WHEN state = 'payable' THEN amount_cents ELSE 0 END) AS payable,
         SUM(CASE WHEN state <> 'reversed' AND renewal THEN amount_cents ELSE 0 END) AS renewals,
         SUM(CASE WHEN state <> 'reversed' AND renewal AND paid_at >= ?2 THEN amount_cents ELSE 0 END) AS renewals_month
       FROM marked m GROUP BY product, currency ORDER BY product, currency`,
    )
    .bind(partnerId, monthStart)
    .all<Record<string, number> & { product: Product; currency: string }>()
  return results.map((r) => ({
    product: r.product,
    currency: r.currency,
    lifetime: { referrals: r.referrals, paid_sales: r.paid_sales, earned: r.earned, paid_out: r.paid_out },
    month: {
      referrals: r.referrals_month,
      paid_sales: r.paid_sales_month,
      earned: r.earned_month,
      paid_out: r.paid_out_month,
    },
    held: r.held,
    payable: r.payable,
    renewals: { lifetime: r.renewals, month: r.renewals_month },
  }))
}

const emptyTotals = (): Totals => ({ referrals: 0, paid_sales: 0, earned: 0, paid_out: 0 })

/**
 * Each product's terms with its summary rows (one per currency), for the portal
 * overview and the feed summary. An offered product with no rows gets one row of
 * zeros in usd. An unlisted product, or one removed from the config, appears only
 * for a partner who has rows for it; a removed one has zero-rate terms.
 */
export async function productSummaries(
  env: Env,
  partnerId: number,
  monthStart: string,
): Promise<{ terms: Terms; rows: ProductSummary[] }[]> {
  const [own, summary] = await Promise.all([ownRates(env, partnerId), summaryFor(env, partnerId, monthStart)])
  const products = program().products
  const listed = Object.entries(products).flatMap(([id, p]) => {
    const rows = summary.filter((s) => s.product === id)
    if (p.unlisted && rows.length === 0) return []
    return [
      {
        terms: termsOf(id, p, own),
        rows: rows.length
          ? rows
          : [
              {
                product: id,
                currency: "usd",
                lifetime: emptyTotals(),
                month: emptyTotals(),
                held: 0,
                payable: 0,
                renewals: { lifetime: 0, month: 0 },
              },
            ],
      },
    ]
  })
  // summaryFor orders by product, so these come out in id order.
  const gone = [...new Set(summary.map((s) => s.product))].filter((id) => !Object.hasOwn(products, id))
  return [
    ...listed,
    ...gone.map((id) => ({
      terms: { product: id, rate_bps: 0, months: null, hold_days: 0 },
      rows: summary.filter((s) => s.product === id),
    })),
  ]
}

/** The first instant of the current UTC month. */
export function monthStart(at = new Date()): string {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1)).toISOString()
}

/** A commission as the partner sees it. */
export interface Referral {
  id: string
  product: Product
  plan: string
  paid_at: string
  payable_at: string
  amount_cents: number
  currency: string
  state: "held" | "payable" | "paid" | "reversed"
  reversed_reason: string | null
  payout_id: string | null
  updated_at: string
}

const REFERRAL_COLUMNS = `'c_' || public_id AS id, product, plan, paid_at, payable_at, amount_cents, currency, state,
  reversed_reason, payout_id, updated_at`

interface ReferralQuery {
  /** Paid on or after `from` and before `to` (ISO instants). */
  from?: string
  to?: string
  /** Changed at or after this instant, for incremental pulls. Inclusive, so a row written in the same millisecond isn't missed. */
  since?: string
  payoutId?: string
  /** Keyset cursor: rows older than this one. */
  after?: { paid_at: string; id: string }
  /** Default: no limit. */
  limit?: number
}

/** Newest first, ordered by (paid_at, id) so a cursor is stable. */
export async function referralsFor(env: Env, partnerId: number, q: ReferralQuery = {}): Promise<Referral[]> {
  const where = ["partner_id = ?"]
  const binds: unknown[] = [partnerId]
  const filter = (sql: string, value: unknown) => {
    where.push(sql)
    binds.push(value)
  }
  if (q.from) filter("paid_at >= ?", q.from)
  if (q.to) filter("paid_at < ?", q.to)
  if (q.since) filter("updated_at >= ?", q.since)
  if (q.payoutId) filter("payout_id = ?", q.payoutId)
  if (q.after) {
    where.push("(paid_at < ? OR (paid_at = ? AND 'c_' || public_id < ?))")
    binds.push(q.after.paid_at, q.after.paid_at, q.after.id)
  }
  const { results } = await env
    .DB!.prepare(
      `SELECT ${REFERRAL_COLUMNS} FROM commissions WHERE ${where.join(" AND ")}
       ORDER BY paid_at DESC, public_id DESC LIMIT ?`,
    )
    .bind(...binds, q.limit ?? -1)
    .all<Referral>()
  return results
}

export interface Payout {
  id: string
  paid_at: string
  amount_cents: number
  currency: string
  paypal_ref: string
  commissions: number
}

export async function payoutsFor(
  env: Env,
  partnerId: number,
  q: { from?: string; to?: string } = {},
): Promise<Payout[]> {
  const where = ["po.partner_id = ?"]
  const binds: unknown[] = [partnerId]
  const filter = (sql: string, value: unknown) => {
    where.push(sql)
    binds.push(value)
  }
  if (q.from) filter("po.paid_at >= ?", q.from)
  if (q.to) filter("po.paid_at < ?", q.to)
  const { results } = await env
    .DB!.prepare(
      `SELECT po.id, po.paid_at, po.amount_cents, po.currency, po.paypal_ref,
         (SELECT COUNT(*) FROM commissions c WHERE c.payout_id = po.id) AS commissions
       FROM payouts po WHERE ${where.join(" AND ")} ORDER BY po.paid_at DESC`,
    )
    .bind(...binds)
    .all<Payout>()
  return results
}

/** A sale as the partner sees it worked out, with the rows that adjusted it since. */
export interface ReferralDetail extends Referral {
  /** What the customer paid towards the sale, after any discount and before tax. */
  basis_cents: number
  /** The partner's rate when the sale was recorded. */
  rate_bps: number
  /** The commission as first recorded: the rate's share of the basis, or see `invoice`. */
  earned_cents: number
  /**
   * The whole invoice, when several payments settled it and this sale is one of them; otherwise null.
   * The rate is applied, and rounded, once on the whole, and the payments share the result.
   */
  invoice: { payments: number; basis_cents: number; earned_cents: number } | null
  /** The window, in months, the sale was recorded under. Null: no limit. */
  window_months: number | null
  /** When its payout was sent, if it is in one. */
  payout_at: string | null
  /** Rows that took some back, or returned it, after the sale was paid out. Oldest first. */
  adjustments: Referral[]
}

/**
 * One of the partner's sales by the id the portal and the feed give it ("c_..."), or null. The id
 * of an adjustment gives the sale it adjusts, so a link from either row leads to the whole account.
 */
export async function referralDetail(env: Env, partnerId: number, id: string): Promise<ReferralDetail | null> {
  const db = env.DB!
  // The sale's own id stays in the query: only the public one leaves it.
  const sale = `(SELECT coalesce(parent_id, id) FROM commissions WHERE partner_id = ?1 AND 'c_' || public_id = ?2)`
  type Whole = NonNullable<ReferralDetail["invoice"]>
  const [{ results: found }, { results: adjustments }, { results: whole }] = await db.batch<
    ReferralDetail | Referral | Whole
  >([
    db
      .prepare(
        `SELECT ${REFERRAL_COLUMNS}, basis_cents, rate_bps, earned_cents, window_months,
           (SELECT po.paid_at FROM payouts po WHERE po.id = commissions.payout_id) AS payout_at
         FROM commissions WHERE partner_id = ?1 AND id = ${sale}`,
      )
      .bind(partnerId, id),
    db
      .prepare(
        `SELECT ${REFERRAL_COLUMNS} FROM commissions WHERE partner_id = ?1 AND parent_id = ${sale}
         ORDER BY paid_at, public_id`,
      )
      .bind(partnerId, id),
    db
      .prepare(
        `SELECT COUNT(*) AS payments, SUM(c.basis_cents) AS basis_cents, SUM(c.earned_cents) AS earned_cents
         FROM commissions c WHERE c.partner_id = ?1 AND c.parent_id IS NULL AND ${saleOf("c")} =
           (SELECT ${saleOf("o")} FROM commissions o WHERE o.partner_id = ?1 AND 'c_' || o.public_id = ?2)`,
      )
      .bind(partnerId, id),
  ])
  const row = found[0] as ReferralDetail | undefined
  if (!row) return null
  const invoice = whole[0] as Whole
  return { ...row, invoice: invoice.payments > 1 ? invoice : null, adjustments: adjustments as Referral[] }
}

/** A product's link for a code. By searchParams: the product's URL may already have a query or a fragment. */
export function referralLink(product: ProductConfig, code: string): string {
  const url = new URL(product.url)
  url.searchParams.set("ref", code)
  return url.href
}

/** The partner's live code. The codes_one_live_per_partner index allows only one. */
export async function liveCode(env: Env, partnerId: number): Promise<string | null> {
  const row = await env
    .DB!.prepare("SELECT code FROM codes WHERE partner_id = ? AND disabled_at IS NULL")
    .bind(partnerId)
    .first<{ code: string }>()
  return row?.code ?? null
}

/**
 * Statements for one db.batch that end a partner's access: every session and
 * login link, and with feedAt every live feed token (revoked at that time) and
 * every grant to a site, approved or waiting.
 * keepLink leaves one link alone. With onlyIfSpent, nothing is revoked unless
 * that session spent that link, so these can run in the same batch as the spend.
 */
export function revokeAccess(
  db: D1Database,
  partnerId: number,
  opts: { feedAt?: string; keepLink?: string; onlyIfSpent?: { link: string; by: string } } = {},
): D1PreparedStatement[] {
  const guard = opts.onlyIfSpent
    ? " AND EXISTS (SELECT 1 FROM login_links s WHERE s.token_hash = ? AND s.spent_by = ?)"
    : ""
  const guardBinds = opts.onlyIfSpent ? [opts.onlyIfSpent.link, opts.onlyIfSpent.by] : []
  return [
    db.prepare(`DELETE FROM sessions WHERE partner_id = ?${guard}`).bind(partnerId, ...guardBinds),
    db
      .prepare(`DELETE FROM login_links WHERE partner_id = ? AND token_hash <> ?${guard}`)
      .bind(partnerId, opts.keepLink ?? "", ...guardBinds),
    ...(opts.feedAt
      ? [
          db
            .prepare(`UPDATE feed_tokens SET revoked_at = ? WHERE partner_id = ? AND revoked_at IS NULL${guard}`)
            .bind(opts.feedAt, partnerId, ...guardBinds),
          db.prepare(`DELETE FROM grants WHERE partner_id = ?${guard}`).bind(partnerId, ...guardBinds),
          db.prepare(`DELETE FROM grant_requests WHERE partner_id = ?${guard}`).bind(partnerId, ...guardBinds),
        ]
      : []),
  ]
}

type LinkPurpose = { purpose: "sign_in" | "welcome" } | { purpose: "email_change"; newEmail: string }
type LoginLink = { link: string; hash: string }

/**
 * Who a link is for, as the caller last read them. `email` is the partner's
 * sign-in email. `session` is the session asking, or null when no one is
 * signed in (a sign-in request, the admin's welcome).
 */
export interface LinkOwner {
  id: number
  email: string
  session: string | null
}

/**
 * Creates a single-use login link; only its hash is stored. An email_change link
 * also makes newEmail the partner's sign-in email when it is used.
 *
 * Returns null, creating nothing, if the owner is out of date (not active,
 * another sign-in email, session ended) or, with unlessUnusedWithinMs, if an
 * unused link of the same purpose was made within that time. The checks and
 * the insert are one statement.
 */
async function createLoginLink(
  env: Env,
  owner: LinkOwner,
  origin: string,
  ttlMs: number,
  kind: LinkPurpose,
  opts: { unlessUnusedWithinMs?: number },
): Promise<LoginLink | null> {
  const { token, hash } = await newToken()
  const at = Date.now()
  const since = opts.unlessUnusedWithinMs === undefined ? null : new Date(at - opts.unlessUnusedWithinMs).toISOString()
  const { meta } = await env
    .DB!.prepare(
      `INSERT INTO login_links (token_hash, partner_id, created_at, expires_at, purpose, new_email) SELECT ?1, ?2, ?3, ?4, ?5, ?6
       WHERE EXISTS (SELECT 1 FROM partners WHERE id = ?2 AND email = ?8 AND status = 'active')
         AND (?9 IS NULL OR ${liveSession("?9", "?2", "?3")})
         AND (?7 IS NULL OR NOT EXISTS
           (SELECT 1 FROM login_links WHERE partner_id = ?2 AND purpose = ?5 AND used_at IS NULL AND created_at > ?7))`,
    )
    .bind(
      hash,
      owner.id,
      new Date(at).toISOString(),
      new Date(at + ttlMs).toISOString(),
      kind.purpose,
      kind.purpose === "email_change" ? kind.newEmail : null,
      since,
      owner.email,
      owner.session,
    )
    .run()
  return meta.changes > 0 ? { link: `${origin}/portal/login/${token}`, hash } : null
}

/**
 * Creates a login link and emails it; `message` builds the email around the link.
 * A link that fails to send is deleted, so it neither stays live nor holds back
 * the next request. Returns null if no link was created.
 */
export async function sendLoginLink(
  env: Env,
  owner: LinkOwner,
  origin: string,
  ttlMs: number,
  kind: LinkPurpose,
  message: (link: string) => Message,
  opts: { unlessUnusedWithinMs?: number } = {},
): Promise<{ sent: boolean; hash: string } | null> {
  const created = await createLoginLink(env, owner, origin, ttlMs, kind, opts)
  if (!created) return null
  const sent = await sendEmail(env, message(created.link))
  if (!sent) await env.DB!.prepare("DELETE FROM login_links WHERE token_hash = ?").bind(created.hash).run()
  return { sent, hash: created.hash }
}
