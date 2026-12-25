/**
 * Lets a site named in the config's `connect` show a partner their earnings. See "Connect" in
 * spec/README.md.
 *
 * POST   /connect/v1/grants       The site asks a partner, by email address
 * DELETE /connect/v1/grants       The site gives up a grant
 * GET    /portal/connect/:token   The link emailed to the partner, with an Approve button
 * POST   /portal/connect/:token   Approves
 * POST   /portal/connect/revoke   The partner disconnects a site
 *
 * Requests from sites are signed (signed.ts). A site can cause an email to be sent, but can read
 * nothing until the partner approves from that email. A grant reads /feed/v1/summary, and
 * /feed/v1/campaigns if the partner approved that too, until either side ends it or the partner's
 * sign-in email changes.
 */

import { connectSites, program, programName } from "./config"
import { connectEmail, sendEmail } from "./email"
import type { Env, ExecutionContext } from "./env"
import { day, errorPage, esc, page, table } from "./html"
import { clientIp, json, runAfterResponse, underRateLimit } from "./http"
import { type Scope, siteRequest } from "./signed"
import { DAY_MS, MINUTE_MS, now } from "./time"
import { newToken, sha256Hex } from "./tokens"

export const CONNECT_PATH = "/connect/v1/grants"
/** Where a partner goes back to on the site, after approving. */
export const RETURN_PATH = "/connect/return"
/** Where a partner starts on the site. ?program= is this program's hostname. */
export const START_PATH = "/connect/start"

/** A site's page for connecting the program at `origin`. */
export const startUrl = (site: string, origin: string) =>
  `${site}${START_PATH}?program=${encodeURIComponent(new URL(origin).host)}`

/** How long an approval link works, and how long its email counts towards ASKS_PER_DAY. */
export const APPROVAL_TTL_MS = DAY_MS
/** Minimum gap between approval emails for one grant, while the last one's link still works. */
export const ASK_GAP_MS = 5 * MINUTE_MS
/** Approval emails per partner per day, over all sites. */
export const ASKS_PER_DAY = 5

const host = (site: string) => new URL(site).host

export async function handleConnect(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  // A program that allows no site has no such route.
  if (connectSites().length === 0) return json({ error: "Not found." }, 404)
  if (!env.DB) return json({ error: "Not configured." }, 503)
  if (req.method !== "POST" && req.method !== "DELETE")
    return json({ error: "Method not allowed." }, 405, { Allow: "POST, DELETE" })
  const tooMany = () => json({ error: "Too many requests." }, 429)
  const headers = { "Cache-Control": "no-store" }

  const signed = await siteRequest(req)
  if (typeof signed === "string") {
    if (!(await underRateLimit(env.FEED_LIMITER, `ip:${clientIp(req)}`))) return tooMany()
    return signed === "unreachable"
      ? json({ error: "The site's keys couldn't be fetched." }, 503, headers)
      : json({ error: "A request signed by a site this program allows is required." }, 401, headers)
  }
  if (!signed.grant) return json({ error: "The request names no grant." }, 400, headers)
  const grant = await sha256Hex(signed.grant)

  if (req.method === "DELETE") {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM grants WHERE id_hash = ? AND site = ?").bind(grant, signed.site),
      env.DB.prepare(
        "UPDATE grant_requests SET closed_at = ? WHERE id_hash = ? AND site = ? AND closed_at IS NULL",
      ).bind(now(), grant, signed.site),
    ])
    // The same whether or not there was one.
    return json({ revoked: true }, 200, headers)
  }

  if (!signed.email) return json({ error: "The request names no email address." }, 400, headers)
  if (!signed.scope) return json({ error: 'scope is "totals" or "campaigns".' }, 400, headers)
  if (!(await underRateLimit(env.FEED_LIMITER, `connect:${signed.site}`))) return tooMany()
  // Runs after the response, so the site can't tell from the answer or its timing who is a partner.
  const { site, email, scope } = signed
  runAfterResponse(ctx, "[connect] approval email", () => ask(env, new URL(req.url).origin, site, email, grant, scope))
  return json({ asked: true }, 202, headers)
}

/**
 * Emails an active partner an approval link. Skipped if the grant already reads what is asked for,
 * the grant id is another partner's or site's, a recent link for the same scope still works, or the
 * day's limit is reached.
 */
async function ask(env: Env, origin: string, site: string, email: string, grant: string, scope: Scope): Promise<void> {
  const db = env.DB!
  const partner = await db
    .prepare("SELECT id, name, email FROM partners WHERE email = ? AND status = 'active'")
    .bind(email)
    .first<{ id: number; name: string; email: string }>()
  if (!partner) return
  const approval = await newToken()
  const at = Date.now()
  const ago = (ms: number) => new Date(at - ms).toISOString()
  const [, { meta }] = await db.batch([
    // The site now holds this grant id, so links for its earlier ones must stop working, even if no
    // email goes out.
    db
      .prepare(
        "UPDATE grant_requests SET closed_at = ? WHERE partner_id = ? AND site = ? AND id_hash <> ? AND closed_at IS NULL",
      )
      .bind(ago(0), partner.id, site, grant),
    // One statement checks the limits and records the email, so concurrent requests can't exceed
    // them. The partner is read again in case they were disabled or changed email.
    db
      .prepare(
        `INSERT INTO grant_requests (token_hash, id_hash, partner_id, site, asked_at, scope)
         SELECT ?1, ?2, p.id, ?3, ?4, ?10 FROM partners p
         WHERE p.id = ?5 AND p.email = ?6 AND p.status = 'active'
           AND NOT EXISTS (SELECT 1 FROM grants
             WHERE id_hash = ?2 AND (scope IN (?10, 'campaigns') OR partner_id <> p.id OR site <> ?3))
           AND NOT EXISTS (SELECT 1 FROM grant_requests
             WHERE id_hash = ?2 AND scope = ?10 AND closed_at IS NULL AND asked_at > ?7)
           AND (SELECT COUNT(*) FROM grant_requests WHERE partner_id = p.id AND asked_at > ?8) < ?9`,
      )
      .bind(
        approval.hash,
        grant,
        site,
        ago(0),
        partner.id,
        partner.email,
        ago(ASK_GAP_MS),
        ago(APPROVAL_TTL_MS),
        ASKS_PER_DAY,
        scope,
      ),
  ])
  if (meta.changes === 0) return
  const sent = await sendEmail(
    env,
    connectEmail(partner.email, partner.name, host(site), `${origin}/portal/connect/${approval.token}`, scope),
  )
  // So that asking again works at once. Links sent earlier for this grant still work.
  if (!sent) await db.prepare("DELETE FROM grant_requests WHERE token_hash = ?").bind(approval.hash).run()
}

const render = (title: string, body: string, status = 200) =>
  page(`${title} · ${programName()}`, body, { nav: [], brand: programName(), status })

const lapsed = () =>
  errorPage(
    `Connect · ${programName()}`,
    "That link has expired or was already used. Ask again from the site you came from.",
    { href: "/portal", label: "Open the partner portal" },
    400,
  )

/** An approval link that still works. ?1 is its token's hash, ?2 the oldest time it could have been sent. */
const OPEN_REQUEST = `FROM grant_requests r JOIN partners p ON p.id = r.partner_id
  WHERE r.token_hash = ?1 AND r.closed_at IS NULL AND r.asked_at > ?2 AND p.status = 'active'`
const lapsedSince = () => new Date(Date.now() - APPROVAL_TTL_MS).toISOString()

interface GrantRequest {
  id_hash: string
  partner_id: number
  site: string
  scope: Scope
}

/** Follows "It would read". */
const scopeReads = (scope: Scope) =>
  scope === "campaigns"
    ? "your earnings totals for each product, and your results by campaign: each campaign's name and code, with its clicks, new customers, sales and earnings"
    : "your earnings totals for each product: what you've earned, what is held, what is payable and what has been paid out"

/** The request an approval link is for, if it can still be approved. */
async function openRequest(env: Env, tokenHash: string): Promise<GrantRequest | null> {
  const row = await env
    .DB!.prepare(`SELECT r.id_hash, r.partner_id, r.site, r.scope ${OPEN_REQUEST}`)
    .bind(tokenHash, lapsedSince())
    .first<GrantRequest>()
  // A site taken out of the config since the email went can no longer be approved.
  return row && connectSites().includes(row.site) ? row : null
}

/** Only shows a button, so a mail scanner opening the link approves nothing. */
export async function approvalPage(env: Env, token: string): Promise<Response> {
  const request = await openRequest(env, await sha256Hex(token))
  if (!request) return lapsed()
  const site = esc(host(request.site))
  return render(
    "Connect",
    `<h1>Show your ${request.scope === "campaigns" ? "earnings and campaigns" : "earnings"} on ${site}?</h1>
<p>${site} asked to show what you've earned as a ${esc(program().company)} partner${request.scope === "campaigns" ? ", and how each of your campaigns did" : ""}.</p>
<p class="muted">It would read ${scopeReads(request.scope)}. It can't change your account, and it sees no customer. You can disconnect it at any time on the portal's Account page.</p>
<form class="stack" method="post" action="/portal/connect/${esc(token)}"><button>Approve</button></form>
<p class="muted">If you didn't ask for this, close this page and nothing is shared.</p>`,
  )
}

export async function approve(env: Env, token: string): Promise<Response> {
  const db = env.DB!
  const link = await sha256Hex(token)
  const request = await openRequest(env, link)
  if (!request) return lapsed()
  // One transaction. The insert reads the link again, so a double click approves once. It replaces
  // the partner's earlier grant to the site, and uses up their other links, except one that would
  // add campaigns to this grant. A grant id that another partner or site has approves nothing.
  const stamp = now()
  const [{ meta }] = await db.batch([
    db
      .prepare(
        `INSERT INTO grants (id_hash, partner_id, site, approved_at, scope)
         SELECT r.id_hash, r.partner_id, r.site, ?3, r.scope ${OPEN_REQUEST}
           AND NOT EXISTS (SELECT 1 FROM grants g WHERE g.id_hash = r.id_hash AND (g.partner_id <> r.partner_id OR g.site <> r.site))
         ON CONFLICT DO UPDATE
           SET id_hash = excluded.id_hash, approved_at = excluded.approved_at, last_used_at = NULL, scope = excluded.scope`,
      )
      .bind(link, lapsedSince(), stamp),
    db
      .prepare(
        `UPDATE grant_requests SET closed_at = ?1 WHERE site = ?3 AND (partner_id = ?2 OR id_hash = ?4) AND closed_at IS NULL
           AND NOT (?5 = 'totals' AND scope = 'campaigns' AND partner_id = ?2 AND id_hash = ?4)
           AND EXISTS (SELECT 1 FROM grants WHERE partner_id = ?2 AND site = ?3 AND id_hash = ?4)`,
      )
      .bind(stamp, request.partner_id, request.site, request.id_hash, request.scope),
  ])
  if (meta.changes === 0) return lapsed()
  const site = esc(host(request.site))
  return render(
    "Connected",
    `<h1>Connected</h1>
<p>${site} can now show your ${esc(program().company)} earnings${request.scope === "campaigns" ? " and campaigns" : ""}.</p>
<p><a href="${esc(request.site + RETURN_PATH)}">Go back to ${site}</a></p>
<p class="muted">To disconnect it, open the Account page of <a href="/portal">the partner portal</a>.</p>`,
  )
}

/**
 * The Account page's section on connected sites, with a link to start at each allowed site not yet
 * connected. The link approves nothing by itself. Empty if the config allows no sites.
 */
export async function connectSection(
  env: Env,
  origin: string,
  partner: { id: number; email: string },
): Promise<string> {
  const sites = connectSites()
  if (sites.length === 0) return ""
  const { results } = await env
    .DB!.prepare(
      `SELECT substr(id_hash, 1, 16) AS ref, site, scope, approved_at, last_used_at FROM grants
       WHERE partner_id = ? AND site IN (SELECT value FROM json_each(?)) ORDER BY approved_at, id_hash`,
    )
    .bind(partner.id, JSON.stringify(sites))
    .all<{ ref: string; site: string; scope: Scope; approved_at: string; last_used_at: string | null }>()
  const list = results.length
    ? table(
        ["Site", "Reads", "Connected", "Last read", ""],
        results.map((g) => [
          esc(host(g.site)),
          g.scope === "campaigns" ? "Totals and campaigns" : "Totals",
          esc(day(g.approved_at)),
          g.last_used_at ? esc(day(g.last_used_at)) : "not read yet",
          `<form method="post" action="/portal/connect/revoke"><input type="hidden" name="ref" value="${esc(g.ref)}"><button class="secondary">Disconnect</button></form>`,
        ]),
      )
    : `<p class="muted">None.</p>`
  const open = sites.filter((site) => !results.some((g) => g.site === site))
  const start = open.length
    ? `<p>${open.map((site) => `<a href="${esc(startUrl(site, origin))}">Connect ${esc(host(site))}</a>`).join(" · ")}</p>
<p class="muted">${open.length === 1 ? "It shows" : "Each shows"} what you earn here beside your other programs. Sign in there as ${esc(partner.email)}, the address this account uses, and ask to connect. We then email you a link to approve it.</p>`
    : ""
  return `<h2>Connected sites</h2>
<p class="muted">Sites you have let show your earnings here. A site reads your totals, and your results by campaign if you agreed to that, and nothing else. It reads nothing until you approve it from an email we send you.</p>
${list}
${start}`
}

/**
 * Ends one of the partner's grants, found by a prefix of its stored hash. Also closes the site's
 * open approval links, such as one to add campaigns.
 */
export async function disconnect(env: Env, partnerId: number, ref: string): Promise<boolean> {
  const db = env.DB!
  const [, { meta }] = await db.batch([
    db
      .prepare(
        `UPDATE grant_requests SET closed_at = ?3 WHERE partner_id = ?1 AND closed_at IS NULL
           AND site IN (SELECT site FROM grants WHERE partner_id = ?1 AND substr(id_hash, 1, 16) = ?2)`,
      )
      .bind(partnerId, ref, now()),
    db.prepare("DELETE FROM grants WHERE partner_id = ? AND substr(id_hash, 1, 16) = ?").bind(partnerId, ref),
  ])
  return meta.changes > 0
}

/**
 * Run daily. Ends grants to sites no longer in the config, so that adding one back doesn't revive
 * old approvals, and deletes expired requests.
 */
export async function clearGrants(env: Env): Promise<void> {
  const db = env.DB!
  const sites = JSON.stringify(connectSites())
  await db.batch([
    db.prepare("DELETE FROM grants WHERE site NOT IN (SELECT value FROM json_each(?))").bind(sites),
    db
      .prepare("DELETE FROM grant_requests WHERE asked_at <= ? OR site NOT IN (SELECT value FROM json_each(?))")
      .bind(lapsedSince(), sites),
  ])
}
