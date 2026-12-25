/**
 * The partner feed, for scripts and aggregators. See spec/README.md.
 *
 *   GET /feed/v1/summary       Per product: terms, lifetime and this month, balances
 *   GET /feed/v1/terms         Per product on offer: the partner's terms in full
 *   GET /feed/v1/campaigns     Per campaign and product: clicks, and by currency, lifetime and this month
 *   GET /feed/v1/commissions   Referral rows, newest first. ?limit= (1–500, default 100),
 *                              ?cursor= (the previous page's next_cursor), ?since= (the
 *                              next_since from the previous pull's first page)
 *   DELETE /feed/v1/token      Revokes the token the request carries
 *
 * Authorization: Bearer <token>, created on the portal's Account page. A site the partner has
 * connected (connect.ts) signs its requests instead, and reads only the summary, and the campaigns
 * if the partner agreed to that. The feed carries what the portal shows: no customer or Stripe ids.
 * Amounts are in the currency's smallest unit. A change to any field would be /feed/v2/.
 */

import { type CampaignTotals, campaignStats } from "./campaigns"
import { productConfig, productName } from "./config"
import type { Env, ExecutionContext } from "./env"
import { underRateLimit, runAfterResponse, clientIp, json } from "./http"
import { type Scope, isSigned, siteRequest } from "./signed"
import { MINUTE_MS, now } from "./time"
import { TOKEN_PATTERN, base64url, base64urlBytes, sha256Hex } from "./tokens"
import { monthStart, productSummaries, referralsFor, termsFor, type Referral } from "./partner-data"
import { exactTerms, summaryTerms } from "./terms"

/** How far next_since reaches back from generated_at: longer than any write takes to commit. */
const SINCE_MARGIN_MS = 5 * MINUTE_MS

const BEARER = new RegExp(`^Bearer (${TOKEN_PATTERN})$`)

const unauthorized = () =>
  json({ error: "A valid feed token is required: Authorization: Bearer <token>." }, 401, {
    "WWW-Authenticate": 'Bearer realm="feed"',
  })

export async function handleFeed(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (!env.DB) return json({ error: "Not configured." }, 503)
  const url = new URL(req.url)
  const revoking = req.method === "DELETE" && url.pathname === "/feed/v1/token"
  if (req.method !== "GET" && !revoking) return json({ error: "Method not allowed." }, 405)
  const tooMany = () => json({ error: "Too many requests." }, 429)
  // Bad tokens are limited per IP and valid ones per token, so partners polled by the same
  // aggregator don't share a limit.
  const refuse = async () =>
    (await underRateLimit(env.FEED_LIMITER, `ip:${clientIp(req)}`)) ? unauthorized() : tooMany()

  if (isSigned(req)) return grantFeed(req, env, ctx, url, refuse, tooMany)
  const token = BEARER.exec(req.headers.get("Authorization") ?? "")?.[1]
  if (!token) return refuse()
  const hash = await sha256Hex(token)
  const partner = await env.DB.prepare(
    `SELECT t.partner_id, t.last_used_at FROM feed_tokens t JOIN partners p ON p.id = t.partner_id
       WHERE t.token_hash = ? AND t.revoked_at IS NULL AND p.status = 'active'`,
  )
    .bind(hash)
    .first<{ partner_id: number; last_used_at: string | null }>()
  if (!partner) return refuse()
  const headers = { "Cache-Control": "no-store" }
  // Before the rate limit, so exhausting a stolen token can't stop its owner revoking it.
  if (revoking) {
    await env.DB.prepare("UPDATE feed_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
      .bind(now(), hash)
      .run()
    return json({ revoked: true }, 200, headers)
  }
  if (!(await underRateLimit(env.FEED_LIMITER, `token:${hash}`))) return tooMany()
  // The portal shows only the day a token was last used, so one write a day is enough.
  if (partner.last_used_at?.slice(0, 10) !== now().slice(0, 10)) {
    runAfterResponse(
      ctx,
      "[feed] last_used_at update",
      env.DB.prepare("UPDATE feed_tokens SET last_used_at = ? WHERE token_hash = ?").bind(now(), hash).run(),
    )
  }

  if (url.pathname === "/feed/v1/summary") return json(await summary(env, partner.partner_id), 200, headers)
  if (url.pathname === "/feed/v1/terms") return json(await terms(env, partner.partner_id), 200, headers)
  if (url.pathname === "/feed/v1/campaigns") return json(await campaigns(env, partner.partner_id), 200, headers)
  if (url.pathname === "/feed/v1/commissions") {
    const result = await commissions(env, partner.partner_id, url)
    return "error" in result ? json(result, 400, headers) : json(result, 200, headers)
  }
  return json({ error: "Not found." }, 404)
}

/** Answers a site's signed request, as far as the partner approved it. */
async function grantFeed(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
  refuse: () => Promise<Response>,
  tooMany: () => Response,
): Promise<Response> {
  const headers = { "Cache-Control": "no-store" }
  const signed = await siteRequest(req)
  if (signed === "unreachable") {
    // Limited like a bad token: whether this is one can't be told without the keys.
    return (await underRateLimit(env.FEED_LIMITER, `ip:${clientIp(req)}`))
      ? json({ error: "The site's keys couldn't be fetched." }, 503, headers)
      : tooMany()
  }
  if (signed === "refused" || !signed.grant) return refuse()
  const wantsCampaigns = url.pathname === "/feed/v1/campaigns"
  if (url.pathname !== "/feed/v1/summary" && !wantsCampaigns)
    return json({ error: "A grant reads /feed/v1/summary and /feed/v1/campaigns, and nothing else." }, 403, headers)
  const hash = await sha256Hex(signed.grant)
  // Before the lookup, so asking about a grant that isn't live is limited too.
  if (!(await underRateLimit(env.FEED_LIMITER, `grant:${hash}`))) return tooMany()
  const grant = await env
    .DB!.prepare(
      `SELECT g.partner_id, g.last_used_at, g.scope FROM grants g JOIN partners p ON p.id = g.partner_id
       WHERE g.id_hash = ? AND g.site = ? AND p.status = 'active'`,
    )
    .bind(hash, signed.site)
    .first<{ partner_id: number; last_used_at: string | null; scope: Scope }>()
  // The same for a grant still waiting, one that has ended and one that never was.
  if (!grant) return json({ error: "No live grant." }, 403, headers)
  if (wantsCampaigns && grant.scope !== "campaigns")
    return json({ error: "The partner hasn't let this site read their campaigns." }, 403, headers)
  // The portal shows only the day a site last read, so one write a day is enough.
  if (grant.last_used_at?.slice(0, 10) !== now().slice(0, 10)) {
    runAfterResponse(
      ctx,
      "[feed] grant last_used_at update",
      env.DB!.prepare("UPDATE grants SET last_used_at = ? WHERE id_hash = ?").bind(now(), hash).run(),
    )
  }
  return json(await (wantsCampaigns ? campaigns : summary)(env, grant.partner_id), 200, headers)
}

async function summary(env: Env, partnerId: number) {
  const month = monthStart()
  const products = await productSummaries(env, partnerId, month)
  return {
    generated_at: now(),
    month_start: month,
    products: products.flatMap(({ terms: t, rows }) =>
      rows.map((s) => ({
        product: t.product,
        name: productName(t.product),
        terms: summaryTerms(t),
        currency: s.currency,
        lifetime: s.lifetime,
        month: s.month,
        held: s.held,
        payable: s.payable,
      })),
    ),
  }
}

async function terms(env: Env, partnerId: number) {
  return {
    generated_at: now(),
    products: (await termsFor(env, partnerId)).map((t) => ({
      product: t.product,
      name: productName(t.product),
      sale: productConfig(t.product)!.sale,
      terms: exactTerms(t),
    })),
  }
}

/** One row for each campaign and product. The partner's plain link has a null `campaign` and `code`. */
async function campaigns(env: Env, partnerId: number) {
  const month = monthStart()
  const [lifetime, thisMonth] = await Promise.all([
    campaignStats(env, { partnerId }),
    campaignStats(env, { partnerId, from: month }),
  ])
  const counts = (t: CampaignTotals | undefined) => ({
    referrals: t?.referrals ?? 0,
    paid_sales: t?.sales ?? 0,
    earned: t?.earned ?? 0,
  })
  return {
    generated_at: now(),
    month_start: month,
    // Anything in the month is also in the lifetime results, so no row is missed.
    campaigns: lifetime.map((s) => {
      const inMonth = thisMonth.find((m) => m.code === s.code && m.product === s.product)
      return {
        campaign: s.campaign,
        code: s.code,
        archived: s.archived,
        product: s.product,
        name: productName(s.product),
        clicks: s.clicks === null ? null : { lifetime: s.clicks, month: inMonth?.clicks ?? 0 },
        totals: s.totals.map((t) => ({
          currency: t.currency,
          lifetime: counts(t),
          month: counts(inMonth?.totals.find((m) => m.currency === t.currency)),
        })),
      }
    }),
  }
}

function readCursor(value: string): { paid_at: string; id: string } | null {
  try {
    const [paid_at, id] = JSON.parse(new TextDecoder().decode(base64urlBytes(value))) as unknown[]
    return typeof paid_at === "string" && typeof id === "string" ? { paid_at, id } : null
  } catch {
    return null
  }
}

async function commissions(
  env: Env,
  partnerId: number,
  url: URL,
): Promise<
  { error: string } | { generated_at: string; next_since: string; data: Referral[]; next_cursor: string | null }
> {
  const p = url.searchParams
  const limit = p.has("limit") ? Number(p.get("limit")) : 100
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) return { error: "limit is a whole number from 1 to 500." }
  const since = p.get("since")
  if (since !== null && Number.isNaN(Date.parse(since))) return { error: "since is an ISO 8601 time." }
  const cursor = p.get("cursor")
  const after = cursor === null ? undefined : readCursor(cursor)
  if (after === null) return { error: "cursor isn't one this feed gave out." }

  // Take the time before the read. A row can be stamped now and committed after the read, so
  // next_since reaches back far enough to catch it.
  const at = Date.now()
  const generatedAt = new Date(at).toISOString()
  const nextSince = new Date(at - SINCE_MARGIN_MS).toISOString()
  // Fetch one extra row to know whether there is a next page.
  const rows = await referralsFor(env, partnerId, {
    since: since === null ? undefined : new Date(since).toISOString(),
    after,
    limit: limit + 1,
  })
  const page = rows.slice(0, limit)
  const last = page[page.length - 1]
  return {
    generated_at: generatedAt,
    next_since: nextSince,
    data: page,
    next_cursor: rows.length > limit && last ? base64url(JSON.stringify([last.paid_at, last.id])) : null,
  }
}
