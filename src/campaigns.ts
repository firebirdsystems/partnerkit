/**
 * Campaigns: codes a partner makes beside their main one, each named for where its link is posted,
 * so they can see which link a sale came by. A code is always looked up whole in `codes`: nothing
 * reads a campaign out of its spelling.
 *
 * Also the daily click counts, for products with countClicks.
 */

import { CODE_HELP, normalizeCode } from "./codes"
import { type Product, productConfig } from "./config"
import { isUniqueViolation } from "./d1"
import type { Env } from "./env"
import { type SessionPartner, liveCode, liveSession, saleOf, stood } from "./partner-data"
import { maybeTestCode } from "./test-referral"
import { now } from "./time"
import { randomLetters } from "./tokens"

/** Campaigns a partner can have at once, not counting archived ones. */
export const MAX_CAMPAIGNS = 50
/** And in all. Archived ones are never deleted, because their links still work. */
export const MAX_CAMPAIGNS_EVER = 500
export const CAMPAIGN_NAME_MAX = 60
/** As in codes.ts and the schema. */
const CODE_MAX = 64
const ENDING = /^[a-z0-9_-]+$/
const RANDOM_TRIES = 5

export interface Campaign {
  code: string
  campaign: string
  created_at: string
  /** When it was archived. */
  disabled_at: string | null
}

/** Live ones first, then by name. */
export async function campaignsOf(env: Env, partnerId: number): Promise<Campaign[]> {
  const { results } = await env
    .DB!.prepare(
      `SELECT code, campaign, created_at, disabled_at FROM codes WHERE partner_id = ? AND campaign IS NOT NULL
       ORDER BY disabled_at IS NOT NULL, campaign COLLATE NOCASE, code`,
    )
    .bind(partnerId)
    .all<Campaign>()
  return results
}

/** How long an ending can be after the main code and a hyphen. Under 1, the campaign gets a random code. */
export const endingRoom = (main: string) => CODE_MAX - main.length - 1

const taken = (code: string) => `The code ${code} is taken. Choose another ending.`

/**
 * The first of `starts` that is another partner's main code, or of `starts` and `codes` that a
 * waiting application asks for.
 */
async function reservedCode(env: Env, partnerId: number, starts: string[], codes: string[]): Promise<string | null> {
  const found = await env
    .DB!.prepare(
      `SELECT code FROM codes WHERE code IN (SELECT value FROM json_each(?1)) AND campaign IS NULL AND partner_id <> ?3
       UNION ALL
       SELECT requested_code FROM partners WHERE status = 'pending' AND requested_code IN (SELECT value FROM json_each(?2))`,
    )
    .bind(JSON.stringify(starts), JSON.stringify([...starts, ...codes]), partnerId)
    .first<{ code: string }>()
  return found?.code ?? null
}

const liveCount = (partner: string) =>
  `(SELECT COUNT(*) FROM codes WHERE partner_id = ${partner} AND campaign IS NOT NULL AND disabled_at IS NULL)`

/**
 * The codes to try for a new campaign: the one the ending makes, or a few random ones if there is no
 * ending. Or why the ending can't be used.
 */
async function codesToTry(
  env: Env,
  partnerId: number,
  main: string,
  ending: string,
): Promise<string[] | { error: string }> {
  if (!ending) {
    const random = (start: string) => Array.from({ length: RANDOM_TRIES }, () => `${start}-${randomLetters(10)}`)
    const codes = random("campaign")
    // Someone can have the code "campaign". Nobody can have "c": a code has at least four characters.
    return (await reservedCode(env, partnerId, ["campaign"], codes)) ? random("c") : codes
  }

  const room = endingRoom(main)
  if (!ENDING.test(ending)) return { error: "The ending can have letters, digits, - and _." }
  // The main code is never cut short to make room: what was left could be someone else's.
  if (ending.length > room)
    return {
      error:
        room < 1
          ? "Your code is too long to add an ending to. Leave the ending blank, and the campaign gets a random code."
          : `The ending can be up to ${room} character${room === 1 ? "" : "s"}, after ${main}-. Shorten it, or leave it blank for a random code.`,
    }
  const code = normalizeCode(`${main}-${ending}`)
  if (!code) return { error: CODE_HELP }
  // Refused even if no test has the code yet: a later test could be given it, and would then claim
  // the campaign's sales.
  if (maybeTestCode(code)) return { error: `Codes like ${code} are kept for test referrals. Choose another ending.` }
  // For "sarah", the ending "jones-spring" would read as a campaign of "sarah-jones".
  const starts = [...code.matchAll(/-/g)].map((m) => code.slice(0, m.index)).filter((s) => s.length > main.length)
  const theirs = await reservedCode(env, partnerId, starts, [code])
  if (theirs === code) return { error: taken(code) }
  if (theirs) return { error: `Codes that start ${theirs}- are another partner's. Choose another ending.` }
  return [code]
}

/**
 * Makes a campaign for the signed-in partner. Returns its code, or what to tell the partner, or null
 * if their session has ended.
 */
export async function makeCampaign(
  env: Env,
  partner: SessionPartner,
  givenName: string,
  givenEnding: string,
): Promise<{ code: string } | { error: string } | null> {
  const name = givenName.replace(/\s+/g, " ").trim()
  // Hidden characters could make two names look identical. Joiners and tags are let through, because
  // emoji and some scripts need them.
  const seen = name.replace(/\u200c|\u200d|[\u{e0020}-\u{e007f}]/gu, "")
  if (!seen.trim() || name.length > CAMPAIGN_NAME_MAX)
    return { error: `Give the campaign a name, up to ${CAMPAIGN_NAME_MAX} characters.` }
  if (/[\p{Cc}\p{Cf}]/u.test(seen))
    return { error: "That name has a hidden character in it, perhaps from where it was copied. Type it in instead." }
  const main = await liveCode(env, partner.id)
  if (!main) return { error: "Your account has no live code. Reply to your welcome email and we'll sort it out." }

  const ending = givenEnding.toLowerCase()
  const codes = await codesToTry(env, partner.id, main, ending)
  if ("error" in codes) return codes

  const db = env.DB!
  const stamp = now()
  for (const code of codes) {
    try {
      // Checked in the insert itself, so concurrent requests can't pass a limit or use a main code
      // that has just been replaced.
      const { meta } = await db
        .prepare(
          `INSERT INTO codes (code, partner_id, created_at, campaign) SELECT ?1, ?2, ?3, ?4
           WHERE ${liveCount("?2")} < ?5
             AND (SELECT COUNT(*) FROM codes WHERE partner_id = ?2 AND campaign IS NOT NULL) < ?6
             AND EXISTS (SELECT 1 FROM codes WHERE code = ?7 AND partner_id = ?2 AND campaign IS NULL AND disabled_at IS NULL)
             AND ${liveSession("?8", "?2", "?3")}`,
        )
        .bind(code, partner.id, stamp, name, MAX_CAMPAIGNS, MAX_CAMPAIGNS_EVER, main, partner.session)
        .run()
      if (meta.changes > 0) return { code }
      return notMade(env, partner, stamp)
    } catch (err) {
      if (!isUniqueViolation(err)) throw err
      const named = await db
        .prepare("SELECT disabled_at FROM codes WHERE partner_id = ? AND campaign = ? COLLATE NOCASE")
        .bind(partner.id, name)
        .first<{ disabled_at: string | null }>()
      if (named)
        return {
          error: `You already have a campaign called "${name}"${named.disabled_at ? ", which is archived. Restore it, or pick another name" : ". Pick another name"}.`,
        }
      if (ending) return { error: taken(code) }
      // That random code exists. Try the next.
    }
  }
  return { error: "No code could be made just now. Try again." }
}

/** Why the insert made nothing. Null if the session has ended. */
async function notMade(env: Env, partner: SessionPartner, stamp: string): Promise<{ error: string } | null> {
  const counts = await env
    .DB!.prepare(
      `SELECT ${liveSession("?2", "?1", "?3")} AS signed_in, ${liveCount("?1")} AS live,
         (SELECT COUNT(*) FROM codes WHERE partner_id = ?1 AND campaign IS NOT NULL) AS ever`,
    )
    .bind(partner.id, partner.session, stamp)
    .first<{ signed_in: number; live: number; ever: number }>()
  if (!counts?.signed_in) return null
  if (counts.ever >= MAX_CAMPAIGNS_EVER)
    return {
      error: `You have made ${MAX_CAMPAIGNS_EVER} campaigns, which is the most an account can hold. Restore an archived one to use it again.`,
    }
  if (counts.live >= MAX_CAMPAIGNS)
    return { error: `You have ${MAX_CAMPAIGNS} campaigns, which is the limit. Archive one first.` }
  return { error: "Your code changed just now. Open this page again and try once more." }
}

/**
 * Archives one of the partner's campaigns, or restores it. False if nothing changed: it was already
 * so, isn't theirs, the session has ended, or restoring would pass MAX_CAMPAIGNS.
 */
export async function archiveCampaign(
  env: Env,
  partner: SessionPartner,
  code: string,
  archive: boolean,
): Promise<boolean> {
  const stamp = now()
  const { meta } = await env
    .DB!.prepare(
      `UPDATE codes SET disabled_at = CASE WHEN ?4 THEN ?3 END
       WHERE code = ?1 AND partner_id = ?2 AND campaign IS NOT NULL AND (disabled_at IS NULL) = ?4
         AND (?4 OR ${liveCount("?2")} < ?5) AND ${liveSession("?6", "?2", "?3")}`,
    )
    .bind(code, partner.id, stamp, archive ? 1 : 0, MAX_CAMPAIGNS, partner.session)
    .run()
  return meta.changes > 0
}

/** What came by one campaign's links to one product. */
export interface CampaignStat {
  partner_id: number
  /** Null, like `campaign`, for the partner's main codes taken together. */
  code: string | null
  campaign: string | null
  archived: boolean
  product: Product
  /** Null if the product doesn't count them. */
  clicks: number | null
  /**
   * New customers since the day the product began counting clicks. Null if one of them typed a
   * promotion code, since they may not have followed the link.
   */
  converted: number | null
  /** By currency. Empty when there were clicks and no sale. */
  totals: CampaignTotals[]
}

/** Clicks have no currency, so they are on CampaignStat. */
export interface CampaignTotals {
  currency: string
  /** Customers whose first sale that stood was in the period and came by this campaign. */
  referrals: number
  /** Sales that stood. */
  sales: number
  /** What customers paid on those sales, before tax and refunds. */
  revenue: number
  /**
   * After refunds. One made after the payout counts on its own day, as in the partner's totals, so
   * this can be negative for a period.
   */
  earned: number
}

interface StatQuery {
  /** Default: every partner. */
  partnerId?: number
  /** From this instant, and before `to`. Clicks go by their day in UTC. */
  from?: string
  to?: string
}

/**
 * Results by campaign, ordered by partner, campaign (the main codes first) and product.
 * Self-referrals are left out, as in the partner's totals. An adjustment row carries its sale's
 * code, so a refund counts against the right campaign.
 */
export async function campaignStats(env: Env, q: StatQuery = {}): Promise<CampaignStat[]> {
  const db = env.DB!
  const binds = [q.partnerId ?? null, q.from ?? null, q.to ?? null]
  // Not "?1 IS NULL OR ...", which would keep SQLite from using an index.
  const whose = (column: string) => (q.partnerId === undefined ? "?1 IS NULL" : `${column} = ?1`)
  // `ckey` is '' for every main code, live or retired, so they count as one.
  type Row = { partner_id: number; ckey: string; product: Product }
  const [{ results: sold }, { results: clicked }, { results: named }] = await Promise.all([
    db
      .prepare(
        `WITH m AS (
           SELECT c.partner_id, c.product, c.currency, c.customer_ref, c.paid_at, c.state, c.amount_cents, c.basis_cents,
             c.promotion_code,
             CASE WHEN k.campaign IS NULL THEN '' ELSE c.code END AS ckey,
             ${saleOf("c")} AS sale,
             ${stood("c")} AS stood
           FROM commissions c LEFT JOIN codes k ON k.code = c.code
           WHERE ${whose("c.partner_id")} AND c.reversed_reason IS NOT 'self_referral'
         ),
         firsts AS (
           -- Each customer's first sale that stood. SQLite takes the bare ckey from the row MIN()
           -- chose. The sale's id settles two paid in the same second, as in the partner's totals.
           SELECT partner_id, product, currency, ckey, MIN(paid_at || ' ' || sale) AS first FROM m WHERE stood
           GROUP BY partner_id, product, currency, coalesce(customer_ref, sale)
         ),
         won AS (
           SELECT partner_id, ckey, product, currency, COUNT(*) AS referrals FROM firsts
           WHERE (?2 IS NULL OR first >= ?2) AND (?3 IS NULL OR first < ?3)
           GROUP BY partner_id, ckey, product, currency
         ),
         arrivals AS (
           -- As firsts, but a customer who bought in two currencies arrived once.
           SELECT partner_id, product, ckey, promotion_code, MIN(paid_at || ' ' || sale) AS first FROM m WHERE stood
           GROUP BY partner_id, product, coalesce(customer_ref, sale)
         ),
         arrived AS (
           SELECT partner_id, ckey, product,
             CASE WHEN COUNT(promotion_code) > 0 THEN NULL ELSE COUNT(*) END AS converted
           FROM arrivals
           WHERE (?2 IS NULL OR first >= ?2) AND (?3 IS NULL OR first < ?3)
             AND first >= (SELECT MIN(day) FROM clicks x WHERE x.product = arrivals.product)
           GROUP BY partner_id, ckey, product
         ),
         sold AS (
           SELECT partner_id, ckey, product, currency,
             COUNT(DISTINCT CASE WHEN stood THEN sale END) AS sales,
             SUM(CASE WHEN stood THEN basis_cents ELSE 0 END) AS revenue,
             SUM(CASE WHEN state <> 'reversed' THEN amount_cents ELSE 0 END) AS earned
           FROM m WHERE (?2 IS NULL OR paid_at >= ?2) AND (?3 IS NULL OR paid_at < ?3)
           GROUP BY partner_id, ckey, product, currency
         )
         SELECT s.partner_id, s.ckey, s.product, s.currency, s.sales, s.revenue, s.earned,
           coalesce(w.referrals, 0) AS referrals, CASE WHEN v.ckey IS NULL THEN 0 ELSE v.converted END AS converted
         FROM sold s LEFT JOIN won w
           ON w.partner_id = s.partner_id AND w.ckey = s.ckey AND w.product = s.product AND w.currency = s.currency
           LEFT JOIN arrived v ON v.partner_id = s.partner_id AND v.ckey = s.ckey AND v.product = s.product
         ORDER BY s.currency`,
      )
      .bind(...binds)
      .all<Row & CampaignTotals & { converted: number | null }>(),
    db
      .prepare(
        `SELECT k.partner_id, CASE WHEN k.campaign IS NULL THEN '' ELSE x.code END AS ckey, x.product, SUM(x.n) AS clicks
         FROM clicks x JOIN codes k ON k.code = x.code
         WHERE ${whose("k.partner_id")}
           AND (?2 IS NULL OR x.day >= substr(?2, 1, 10)) AND (?3 IS NULL OR x.day < substr(?3, 1, 10))
         GROUP BY k.partner_id, ckey, x.product`,
      )
      .bind(...binds)
      .all<Row & { clicks: number }>(),
    db
      .prepare(
        `SELECT code, campaign, disabled_at IS NOT NULL AS archived FROM codes WHERE campaign IS NOT NULL AND ${whose("partner_id")}`,
      )
      .bind(binds[0])
      .all<{ code: string; campaign: string; archived: number }>(),
  ])

  const names = new Map(named.map((n) => [n.code, n]))
  const stats = new Map<string, CampaignStat>()
  const statOf = ({ partner_id, ckey, product }: Row): CampaignStat => {
    const key = `${partner_id} ${ckey} ${product}`
    const stat = stats.get(key) ?? {
      partner_id,
      code: ckey || null,
      campaign: names.get(ckey)?.campaign ?? null,
      archived: Boolean(names.get(ckey)?.archived),
      product,
      clicks: productConfig(product)?.countClicks ? 0 : null,
      converted: 0,
      totals: [],
    }
    stats.set(key, stat)
    return stat
  }
  for (const row of sold) {
    const stat = statOf(row)
    const { currency, referrals, sales, revenue, earned } = row
    stat.converted = row.converted
    stat.totals.push({ currency, referrals, sales, revenue, earned })
  }
  // A product that has stopped counting keeps its old clicks, but they aren't shown.
  for (const row of clicked) if (productConfig(row.product)?.countClicks) statOf(row).clicks = row.clicks
  const place = (s: CampaignStat) => (s.campaign === null ? "" : ` ${s.campaign.toLowerCase()} ${s.code}`)
  return [...stats.values()].sort(
    (a, b) => a.partner_id - b.partner_id || compare(place(a), place(b)) || compare(a.product, b.product),
  )
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * Counts one visit by an active partner's link to a product with countClicks. Never throws, because
 * a product's site calls it while answering a visitor.
 */
export async function recordVisit(env: Env, value: unknown, product: unknown): Promise<void> {
  const code = normalizeCode(value)
  if (!code || !env.DB || typeof product !== "string" || !productConfig(product)?.countClicks) return
  try {
    await env.DB.prepare(
      `INSERT INTO clicks (day, code, product, n) SELECT ?1, c.code, ?3, 1
       FROM codes c JOIN partners p ON p.id = c.partner_id WHERE c.code = ?2 AND p.status = 'active'
       ON CONFLICT (day, code, product) DO UPDATE SET n = n + 1`,
    )
      .bind(now().slice(0, 10), code, product)
      .run()
  } catch (err) {
    console.error("[clicks] counting a visit failed:", (err as Error).message)
  }
}
