/**
 * Partner queries shared by the portal, the feed and the admin, plus login links and access
 * revocation. Partners never see customer refs or Stripe ids: a row is named by its random
 * public_id.
 */

import { sendEmail, type Message } from "./email"
import { offeredProducts, program, type ProductConfig } from "./config"
import type { D1Database, D1PreparedStatement } from "./d1"
import type { Env, Product } from "./env"
import { DAY_MS } from "./time"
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
 * SQL column for a partners row `p` that isn't approved: 'taken' if its requested code exists (live
 * or retired), 'shared' if another pending application asked for it too, otherwise NULL.
 */
export const REQUESTED_CLASH = `CASE WHEN p.approved_at IS NULL AND p.requested_code IS NOT NULL THEN
    CASE WHEN EXISTS (SELECT 1 FROM codes WHERE code = p.requested_code) THEN 'taken'
         WHEN EXISTS (SELECT 1 FROM partners o WHERE o.status = 'pending' AND o.requested_code = p.requested_code AND o.id <> p.id) THEN 'shared'
    END
  END AS requested_clash`

/** The signed-in partner and the hash of their session. No admin notes or bookkeeping. */
export type SessionPartner = Pick<PartnerRow, "id" | "name" | "email" | "paypal_email"> & { session: string }

/**
 * SQL that is true while the session is live and its partner active. Arguments are bind parameters,
 * like "?2". Writes include it because the session can be revoked mid-request.
 */
export const liveSession = (hash: string, partnerId: string, at: string) =>
  `EXISTS (SELECT 1 FROM sessions ls JOIN partners lp ON lp.id = ls.partner_id
     WHERE ls.token_hash = ${hash} AND ls.partner_id = ${partnerId} AND ls.expires_at > ${at} AND lp.status = 'active')`

/** A product's terms as a partner has them. */
export interface Terms {
  product: Product
  /** 0 when the product pays `amounts`. */
  rate_bps: number
  /** By currency. Null: the product pays the rate. */
  amounts: Record<string, number> | null
  /** Null: no limit, or it goes by `payments`. */
  months: number | null
  /** Null: it goes by `months`. */
  payments: number | null
  hold_days: number
}

/** What an admin set for one partner, in place of the products' rates and amounts. */
interface Own {
  rates: Map<Product, number>
  /** Keyed "<product> <currency>". */
  amounts: Map<string, number>
}
const NO_OWN: Own = { rates: new Map(), amounts: new Map() }

async function ownTerms(env: Env, partnerId: number): Promise<Own> {
  const db = env.DB!
  const [rates, amounts] = await db.batch<{ product: Product; rate_bps: number; currency: string; cents: number }>([
    db.prepare("SELECT product, rate_bps FROM partner_rates WHERE partner_id = ?").bind(partnerId),
    db.prepare("SELECT product, currency, cents FROM partner_amounts WHERE partner_id = ?").bind(partnerId),
  ])
  return {
    rates: new Map(rates.results.map((r) => [r.product, r.rate_bps])),
    amounts: new Map(amounts.results.map((a) => [`${a.product} ${a.currency}`, a.cents])),
  }
}

/** Must agree with payOn in commissions.ts. */
const termsOf = (id: Product, { terms: t }: ProductConfig, own: Own): Terms => ({
  product: id,
  rate_bps: t.amounts ? 0 : (own.rates.get(id) ?? t.rateBps!),
  amounts: t.amounts
    ? Object.fromEntries(Object.entries(t.amounts).map(([c, cents]) => [c, own.amounts.get(`${id} ${c}`) ?? cents]))
    : null,
  months: t.months ?? null,
  payments: t.payments ?? null,
  hold_days: t.holdDays,
})

/** A product's terms as the program offers them, before any partner's own. */
export const productTerms = (id: Product, p: ProductConfig): Terms => termsOf(id, p, NO_OWN)

/** The terms on each offered product, with the partner's own rate or amounts if they have them. */
export async function termsFor(env: Env, partnerId: number): Promise<Terms[]> {
  const own = await ownTerms(env, partnerId)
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
  /** The part of `earned` from a customer's payments after their first sale that wasn't reversed. */
  renewals: { lifetime: number; month: number }
}

/**
 * SQL for the sale that commission row `c` belongs to. Adjustments and the several payments of one
 * invoice all belong to one sale.
 */
export const saleOf = (c: string) => {
  const row = `coalesce(${c}.parent_id, ${c}.id)`
  return `CASE WHEN instr(${row}, ':pay:') > 0 THEN substr(${row}, 1, instr(${row}, ':pay:') - 1) ELSE ${row} END`
}

/**
 * SQL that is true for a sale `c` that stood: not reversed, and not refunded in full after it was
 * paid out (that reversal is a separate adjustment row, so the sale's net is its amount plus its
 * adjustments). A sale that earned nothing to begin with (a 0% rate) stands unless reversed.
 */
export const stood = (c: string) =>
  `${c}.parent_id IS NULL AND ${c}.state <> 'reversed' AND ${c}.reversed_reason IS NOT 'outside_window'
     AND (${c}.earned_cents = 0 OR ${c}.amount_cents + coalesce(
       (SELECT SUM(a.amount_cents) FROM commissions a WHERE a.parent_id = ${c}.id AND a.state <> 'reversed'), 0) > 0)`

/** Totals per product and currency. Self-referrals are left out; the referrals list still shows them. */
export async function summaryFor(env: Env, partnerId: number, monthStart: string): Promise<ProductSummary[]> {
  const { results } = await env
    .DB!.prepare(
      `WITH m AS (
         SELECT c.*, po.paid_at AS payout_at,
           ${saleOf("c")} AS sale,
           -- When that sale was paid. An adjustment has its own, later, paid_at.
           coalesce(r.paid_at, c.paid_at) AS sale_at,
           ${stood("c")} AS stood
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
 * Each product's terms with its totals, one row per currency. An offered product with no sales gets
 * a row of zeros, in usd or in the first currency of its amounts. Unlisted and removed products
 * appear only if the partner has sales of them.
 */
export async function productSummaries(
  env: Env,
  partnerId: number,
  monthStart: string,
): Promise<{ terms: Terms; rows: ProductSummary[] }[]> {
  const [own, summary] = await Promise.all([ownTerms(env, partnerId), summaryFor(env, partnerId, monthStart)])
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
                currency: p.terms.amounts ? Object.keys(p.terms.amounts)[0]! : "usd",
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
      terms: { product: id, rate_bps: 0, amounts: null, months: null, payments: null, hold_days: 0 },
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

const CAMPAIGN_OF = "(SELECT k.campaign FROM codes k WHERE k.code = commissions.code)"

interface ReferralQuery {
  /** Adds each row's `campaign`. Not for the feed, whose v1 rows are fixed. */
  campaign?: boolean
  /** Paid on or after `from` and before `to` (ISO instants). */
  from?: string
  to?: string
  /** Changed at or after this instant. Inclusive, so a row written in the same millisecond isn't missed. */
  since?: string
  payoutId?: string
  /** Keyset cursor: rows older than this one. */
  after?: { paid_at: string; id: string }
  /** Default: no limit. */
  limit?: number
}

/** Newest first, ordered by (paid_at, id) so a cursor is stable. */
export async function referralsFor(
  env: Env,
  partnerId: number,
  q: ReferralQuery = {},
): Promise<(Referral & { campaign?: string | null })[]> {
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
      `SELECT ${REFERRAL_COLUMNS}${q.campaign ? `, ${CAMPAIGN_OF} AS campaign` : ""} FROM commissions WHERE ${where.join(" AND ")}
       ORDER BY paid_at DESC, public_id DESC LIMIT ?`,
    )
    .bind(...binds, q.limit ?? -1)
    .all<Referral & { campaign?: string | null }>()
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
  /** The partner's rate when the sale was recorded. 0 with a fixed amount. */
  rate_bps: number
  /** For the whole sale. Null: it earned the rate. */
  fixed_cents: number | null
  /** The commission as first recorded: the rate's share of the basis or the fixed amount, or see `invoice`. */
  earned_cents: number
  /**
   * The whole invoice, when this sale is one of several payments for it. The rate is applied and
   * rounded once, on the whole.
   */
  invoice: { payments: number; basis_cents: number; earned_cents: number } | null
  /** The window, in months, the sale was recorded under. Null: no limit, or see `window_payments`. */
  window_months: number | null
  /** The same, as a number of the customer's payments. Null: it went by months. */
  window_payments: number | null
  /** The campaign's name. Null: the partner's plain link. */
  campaign: string | null
  /** When its payout was sent, if it is in one. */
  payout_at: string | null
  /** Rows that took some back, or returned it, after the sale was paid out. Oldest first. */
  adjustments: Referral[]
}

/** One of the partner's sales by its public id ("c_..."). An adjustment's id gives the sale it adjusts. */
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
        `SELECT ${REFERRAL_COLUMNS}, basis_cents, rate_bps, fixed_cents, earned_cents, window_months, window_payments,
           ${CAMPAIGN_OF} AS campaign,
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

/** Uses searchParams because the product's URL may already have a query or fragment. */
export function referralLink(product: ProductConfig, code: string): string {
  const url = new URL(product.url)
  url.searchParams.set("ref", code)
  return url.href
}

/** The partner's live main code. The codes_one_live_per_partner index allows only one. */
export async function liveCode(env: Env, partnerId: number): Promise<string | null> {
  const row = await env
    .DB!.prepare("SELECT code FROM codes WHERE partner_id = ? AND disabled_at IS NULL AND campaign IS NULL")
    .bind(partnerId)
    .first<{ code: string }>()
  return row?.code ?? null
}

/**
 * Statements that end a partner's access: every session and login link, and with feedAt every feed
 * token and site grant. keepLink spares one link. With onlyIfSpent, they do nothing unless that
 * session spent that link, so they can share a batch with the spend.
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

/** Who a link is for, as last read. `session` is null when no one is signed in. */
export interface LinkOwner {
  id: number
  email: string
  session: string | null
}

/**
 * A single-use login link, and the statement that stores its hash. An email_change link also sets
 * newEmail when used.
 *
 * The statement stores nothing if the owner is out of date, if another partner uses newEmail or,
 * with unlessUnusedWithinMs, if a recent link of the same purpose is still unused.
 */
async function draftLoginLink(
  db: D1Database,
  owner: LinkOwner,
  origin: string,
  ttlMs: number,
  kind: LinkPurpose,
  opts: { unlessUnusedWithinMs?: number } = {},
): Promise<{ link: string; hash: string; insert: D1PreparedStatement }> {
  const { token, hash } = await newToken()
  const at = Date.now()
  const since = opts.unlessUnusedWithinMs === undefined ? null : new Date(at - opts.unlessUnusedWithinMs).toISOString()
  const insert = db
    .prepare(
      `INSERT INTO login_links (token_hash, partner_id, created_at, expires_at, purpose, new_email) SELECT ?1, ?2, ?3, ?4, ?5, ?6
       WHERE EXISTS (SELECT 1 FROM partners WHERE id = ?2 AND email = ?8 AND status = 'active')
         AND (?6 IS NULL OR NOT EXISTS (SELECT 1 FROM partners WHERE email = ?6))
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
  return { link: `${origin}/portal/login/${token}`, hash, insert }
}

/** Emails a stored link. If sending fails, the link is deleted so it doesn't block the next request. */
async function emailLink(env: Env, hash: string, message: Message): Promise<boolean> {
  const sent = await sendEmail(env, message)
  if (!sent) await env.DB!.prepare("DELETE FROM login_links WHERE token_hash = ?").bind(hash).run()
  return sent
}

/** Creates a login link and emails it. Returns null if no link was created. */
export async function sendLoginLink(
  env: Env,
  owner: LinkOwner,
  origin: string,
  ttlMs: number,
  purpose: "sign_in" | "welcome",
  message: (link: string) => Message,
  opts: { unlessUnusedWithinMs?: number } = {},
): Promise<{ sent: boolean; hash: string } | null> {
  const { link, hash, insert } = await draftLoginLink(env.DB!, owner, origin, ttlMs, { purpose }, opts)
  if ((await insert.run()).meta.changes === 0) return null
  return { sent: await emailLink(env, hash, message(link)), hash }
}

/**
 * Records a request for a new sign-in email and stores its link, in one batch. A partner who then
 * cancels always finds the link there to delete, however late its email goes out.
 *
 * Returns null if the partner is at the day's cap. Otherwise `send` emails the link, or does
 * nothing if none was stored.
 */
export async function requestEmailChange(
  env: Env,
  owner: LinkOwner,
  origin: string,
  newEmail: string,
  limits: { ttlMs: number; perDay: number },
  message: (link: string) => Message,
): Promise<{ send: () => Promise<unknown> } | null> {
  const db = env.DB!
  const at = Date.now()
  const { link, hash, insert } = await draftLoginLink(db, owner, origin, limits.ttlMs, {
    purpose: "email_change",
    newEmail,
  })
  const [counted, stored] = await db.batch([
    db
      .prepare(
        `INSERT INTO email_change_requests (partner_id, requested_at) SELECT ?1, ?2
         WHERE (SELECT COUNT(*) FROM email_change_requests WHERE partner_id = ?1 AND requested_at > ?3) < ?4`,
      )
      .bind(owner.id, new Date(at).toISOString(), new Date(at - DAY_MS).toISOString(), limits.perDay),
    insert,
  ])
  const made = stored!.meta.changes > 0
  if (counted!.meta.changes === 0) {
    // Over the cap. No one was given this link, so it only has to be tidied away.
    if (made) await db.prepare("DELETE FROM login_links WHERE token_hash = ?").bind(hash).run()
    return null
  }
  return { send: async () => made && emailLink(env, hash, message(link)) }
}
