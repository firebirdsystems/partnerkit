/**
 * The partner portal, /portal/*.
 *
 * Every POST must come from this origin; the SameSite=Lax cookie is not relied on for that.
 */

import { acceptInPortal, agreementNotice, agreementSection } from "./agreement"
import { accountChangedEmail, confirmEmailEmail, loginLinkEmail, sendEmail } from "./email"
import { program, programName, cookieDays, offeredProducts, productConfig, productName, programPath } from "./config"
import { CAMPAIGN_NAME_MAX, archiveCampaign, campaignStats, campaignsOf, endingRoom, makeCampaign } from "./campaigns"
import { campaignName, campaignTable, rangeForm } from "./campaign-view"
import { approvalPage, approve, connectSection, disconnect } from "./connect"
import { isUniqueViolation } from "./d1"
import { siteUrl, type Env, type ExecutionContext } from "./env"
import { underRateLimit, runAfterResponse, clientIp, json, readForm } from "./http"
import { PARTNER_FIELDS_HELP, PAYPAL_CHANGE_HOLD_MS, foldEmail, partnerFields, validEmail } from "./partner-fields"
import { type Route, route } from "./routes"
import { DAY_MS, MINUTE_MS, dateRange, now } from "./time"
import { TOKEN_PATTERN, newToken, sha256Hex } from "./tokens"
import { back, banner, day, errorPage, esc, money, page, redirect, stateLabel, stateText, table } from "./html"
import { csv, toSpreadsheetNumber } from "./csv"
import { referralView } from "./referral-view"
import { commonTerms, payLabel, termsText } from "./terms"
import {
  liveCode,
  monthStart,
  liveSession,
  payoutsFor,
  productSummaries,
  referralDetail,
  referralLink,
  referralsFor,
  revokeAccess,
  requestEmailChange,
  sendLoginLink,
  termsFor,
  type ProductSummary,
  type SessionPartner,
  type Referral,
  type Terms,
} from "./partner-data"

const COOKIE = "__Host-partner_session"
const TOKEN = new RegExp(`^${TOKEN_PATTERN}$`)
const LINK_PATH = new RegExp(`^/portal/login/(${TOKEN_PATTERN})$`)
const CONNECT_PATH = new RegExp(`^/portal/connect/(${TOKEN_PATTERN})$`)
const REFERRAL_PATH = /^\/portal\/referrals\/(c_[0-9a-f]{16})$/
const LOGIN_LINK_TTL = 15 * MINUTE_MS
/**
 * Minimum gap between sign-in emails. Shorter than LOGIN_LINK_TTL, so there is always a working
 * link in the inbox.
 */
const SIGN_IN_EMAIL_GAP = 5 * MINUTE_MS
/** How long the link confirming a new sign-in email works. */
const EMAIL_CHANGE_TTL = 1 * DAY_MS
/** Confirmation emails a partner can send to new addresses per day. */
const EMAIL_CHANGES_PER_DAY = 5
const SESSION_TTL = 30 * DAY_MS

const NAV: [string, string][] = [
  ["/portal", "Overview"],
  ["/portal/links", "Your links"],
  ["/portal/campaigns", "Campaigns"],
  ["/portal/referrals", "Referrals"],
  ["/portal/payouts", "Payouts"],
  ["/portal/account", "Account"],
]

const render = (title: string, body: string, opts: { nav?: boolean; status?: number } = {}) =>
  page(`${title} · ${programName()}`, body, {
    nav: opts.nav === false ? [] : NAV,
    brand: programName(),
    script: "/portal/app.js",
    status: opts.status,
  })

function cookieValue(req: Request, name: string): string | null {
  for (const part of (req.headers.get("Cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=")
    if (k === name) return v.join("=")
  }
  return null
}

async function sessionHash(req: Request): Promise<string | null> {
  const token = cookieValue(req, COOKIE)
  return token && TOKEN.test(token) ? sha256Hex(token) : null
}

/** The signed-in partner, if the session is live and the partner is still active. */
async function currentPartner(req: Request, env: Env): Promise<SessionPartner | null> {
  const hash = await sessionHash(req)
  return hash ? currentPartnerBySession(env, hash) : null
}

async function currentPartnerBySession(env: Env, hash: string): Promise<SessionPartner | null> {
  return env
    .DB!.prepare(
      `SELECT p.id, p.name, p.email, p.paypal_email, s.token_hash AS session
       FROM sessions s JOIN partners p ON p.id = s.partner_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND p.status = 'active'`,
    )
    .bind(hash, now())
    .first<SessionPartner>()
}

const sessionCookie = (token: string, maxAgeSeconds: number) =>
  `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`

interface PageRequest {
  env: Env
  url: URL
  partner: SessionPartner
  /** The message a redirect left for this page, after any request to accept the partner terms. */
  flash: string
}

const PAGES: Route<PageRequest>[] = [
  ["/portal", ({ env, partner, flash }) => overview(env, partner, flash)],
  ["/portal/links", ({ env, partner, flash }) => linksPage(env, partner, flash)],
  ["/portal/campaigns", ({ env, partner, url, flash }) => campaignsPage(env, partner, url, flash)],
  ["/portal/referrals", ({ env, partner, url }) => referralsPage(env, partner, url)],
  ["/portal/referrals.csv", ({ env, partner, url }) => referralsCsv(env, partner, url)],
  [REFERRAL_PATH, ({ env, partner }, id) => referralPage(env, partner, id)],
  ["/portal/payouts", ({ env, partner }) => payoutsPage(env, partner)],
  ["/portal/payouts.csv", ({ env, partner, url }) => payoutsCsv(env, partner, url)],
  ["/portal/account", ({ env, partner, url, flash }) => accountPage(env, url.origin, partner, flash)],
]

interface FormRequest {
  env: Env
  ctx: ExecutionContext
  origin: string
  partner: SessionPartner
  field: (name: string) => string
}

const FORMS: Route<FormRequest>[] = [
  ["/portal/agreement", ({ env, partner, field }) => acceptInPortal(env, partner, field)],
  ["/portal/campaigns", ({ env, partner, field }) => newCampaign(env, partner, field("name"), field("ending"))],
  ["/portal/campaigns/archive", ({ env, partner, field }) => setArchived(env, partner, field("code"), true)],
  ["/portal/campaigns/restore", ({ env, partner, field }) => setArchived(env, partner, field("code"), false)],
  ["/portal/account", ({ env, ctx, origin, partner, field }) => saveAccount(env, ctx, origin, partner, field)],
  ["/portal/account/cancel-email", ({ env, partner }) => cancelEmailChange(env, partner)],
  ["/portal/feed-token", ({ env, origin, partner, field }) => newFeedToken(env, origin, partner, field("label"))],
  ["/portal/feed-token/revoke", ({ env, partner, field }) => revokeFeedToken(env, partner, field("ref"))],
  [
    "/portal/connect/revoke",
    async ({ env, partner, field }) =>
      (await disconnect(env, partner.id, field("ref")))
        ? back("/portal/account", "msg", "Disconnected. That site can no longer read your earnings.")
        : back("/portal/account", "err", "That site was already disconnected."),
  ],
]

export async function handlePortal(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (!env.DB) return json({ error: "Not configured." }, 503)
  const url = new URL(req.url)
  const path = url.pathname.replace(/(?<!\/)\/+$/, "") || "/"

  if (req.method === "GET" && path === "/portal/app.js") return script()

  let field = (_k: string) => ""
  if (req.method === "POST") {
    const read = await readForm(req, [url.origin])
    if (read instanceof Response) return read
    field = read
  } else if (req.method !== "GET") {
    return new Response("Method not allowed", { status: 405 })
  }

  // These routes need no session.
  if (path === "/portal/login")
    return req.method === "GET" ? loginPage(req, env, url) : requestLink(req, env, ctx, url, field("email"))
  const link = LINK_PATH.exec(path)?.[1]
  if (link) return req.method === "GET" ? confirmPage(link) : useLink(env, ctx, link)
  if (req.method === "POST" && path === "/portal/logout") return logout(req, env)
  // The link is what approves, as a sign-in link is what signs in.
  const asked = CONNECT_PATH.exec(path)?.[1]
  if (asked) return req.method === "GET" ? approvalPage(env, asked) : approve(env, asked)

  const partner = await currentPartner(req, env)
  if (!partner) return req.method === "GET" ? redirect("/portal/login") : new Response("Forbidden", { status: 403 })

  return req.method === "GET"
    ? route(PAGES, path, {
        env,
        url,
        partner,
        flash: (path.endsWith(".csv") ? "" : await agreementNotice(env, partner)) + banner(req, url),
      })
    : route(FORMS, path, { env, ctx, origin: url.origin, partner, field })
}

// ---- Signing in ----

function loginPage(req: Request, env: Env, url: URL): Response {
  return render(
    "Sign in",
    `${banner(req, url)}
<h1>Partner sign-in</h1>
<p class="muted">Enter the email your partner account uses. We'll send a link that signs you in; there's no password.</p>
<form class="stack" method="post" action="/portal/login">
  <label>Email <input name="email" type="email" placeholder="you@example.com" required autocomplete="email"></label>
  <button>Email me a sign-in link</button>
</form>
<p class="muted">Not a partner yet? <a href="${esc(siteUrl(env, programPath()))}">Apply here</a>.</p>`,
    { nav: false },
  )
}

async function requestLink(req: Request, env: Env, ctx: ExecutionContext, url: URL, raw: string): Promise<Response> {
  const email = foldEmail(raw)
  if (!validEmail(email)) return back("/portal/login", "err", "That doesn't look like an email address.")
  if (!(await underRateLimit(env.LOGIN_LIMITER, `ip:${clientIp(req)}`))) {
    return render("Sign in", `<p class="msg err">Too many sign-in requests. Wait a minute and try again.</p>`, {
      nav: false,
      status: 429,
    })
  }
  // Runs after the response, so neither the page nor its timing reveals who is a partner.
  runAfterResponse(ctx, "[portal] sign-in link", async () => {
    const p = await env
      .DB!.prepare("SELECT id, name, email FROM partners WHERE email = ? AND status = 'active'")
      .bind(email)
      .first<{ id: number; name: string; email: string }>()
    if (!p) return
    await sendLoginLink(
      env,
      { ...p, session: null },
      url.origin,
      LOGIN_LINK_TTL,
      "sign_in",
      (link) => loginLinkEmail(p.email, p.name, link),
      { unlessUnusedWithinMs: SIGN_IN_EMAIL_GAP },
    )
  })
  return render(
    "Check your inbox",
    `<h1>Check your inbox</h1>
<p>If ${esc(email)} belongs to a partner account, a sign-in link is on its way. It works once, for 15 minutes.</p>
<p class="muted">Nothing arrived after a few minutes? Check spam, then <a href="/portal/login">ask again</a>.</p>`,
    { nav: false },
  )
}

/** Shows only a button, so opening the link (or a mail scanner opening it) signs no one in. */
function confirmPage(token: string): Response {
  return render(
    "Sign in",
    `<h1>Sign in</h1>
<form class="stack" method="post" action="/portal/login/${esc(token)}"><button>Sign in to the partner portal</button></form>`,
    { nav: false },
  )
}

const linkProblem = (message: string, status: number) =>
  errorPage(`Sign in · ${programName()}`, message, { href: "/portal/login", label: "Get a new sign-in link" }, status)

async function useLink(env: Env, ctx: ExecutionContext, token: string): Promise<Response> {
  const db = env.DB!
  const [hash, session] = await Promise.all([sha256Hex(token), newToken()])
  const at = new Date()
  const stamp = at.toISOString()
  const expired = () => linkProblem("That sign-in link has expired or was already used.", 400)

  const link = await db
    .prepare(
      `SELECT l.partner_id, l.new_email, p.name, p.email FROM login_links l JOIN partners p ON p.id = l.partner_id
       WHERE l.token_hash = ? AND l.used_at IS NULL AND l.expires_at > ? AND p.status = 'active'`,
    )
    .bind(hash, stamp)
    .first<{ partner_id: number; new_email: string | null; name: string; email: string }>()
  if (!link) return expired()
  const changed = link.new_email !== null && link.new_email !== link.email

  // Spend the link, change the email and start the session in one transaction. The spend records
  // this request's session hash and the later statements check for it, so of two simultaneous
  // requests only one succeeds.
  const spentBy = "SELECT partner_id FROM login_links WHERE token_hash = ?2 AND spent_by = ?3"
  let results
  try {
    results = await db.batch([
      db
        .prepare(
          "UPDATE login_links SET used_at = ?1, spent_by = ?3 WHERE token_hash = ?2 AND used_at IS NULL AND expires_at > ?1",
        )
        .bind(stamp, hash, session.hash),
      ...(changed
        ? [
            db
              .prepare(`UPDATE partners SET email = ?4 WHERE id = (${spentBy})`)
              .bind(stamp, hash, session.hash, link.new_email),
            // The old mailbox may be compromised, so end every other session, link and feed token.
            ...revokeAccess(db, link.partner_id, {
              feedAt: stamp,
              keepLink: hash,
              onlyIfSpent: { link: hash, by: session.hash },
            }),
          ]
        : []),
      db
        .prepare(
          `INSERT INTO sessions (token_hash, partner_id, created_at, expires_at)
           SELECT ?3, l.partner_id, ?1, ?4 FROM login_links l JOIN partners p ON p.id = l.partner_id
           WHERE l.token_hash = ?2 AND l.spent_by = ?3 AND p.status = 'active'`,
        )
        .bind(stamp, hash, session.hash, new Date(at.getTime() + SESSION_TTL).toISOString()),
    ])
  } catch (err) {
    // Safe to say: only someone who reads the new address's mail gets here.
    if (isUniqueViolation(err)) {
      return linkProblem("Another partner account already uses this email, so your sign-in email wasn't changed.", 409)
    }
    throw err
  }
  if (results[results.length - 1].meta.changes === 0) return expired()

  if (changed) {
    runAfterResponse(
      ctx,
      "[portal] email change notice",
      sendEmail(
        env,
        accountChangedEmail(
          link.email,
          link.name,
          [
            `Sign-in email: now ${link.new_email} (other devices were signed out, feed tokens revoked and connected sites disconnected)`,
          ],
          env.ADMIN_EMAIL,
        ),
      ),
    )
  }
  return redirect(
    changed
      ? `/portal/account?msg=${encodeURIComponent(`Your sign-in email is now ${link.new_email}. Other devices were signed out, any feed tokens revoked and any connected sites disconnected.`)}`
      : "/portal",
    { "Set-Cookie": sessionCookie(session.token, SESSION_TTL / 1000) },
  )
}

async function logout(req: Request, env: Env): Promise<Response> {
  const hash = await sessionHash(req)
  if (hash) await env.DB!.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(hash).run()
  return redirect("/portal/login", { "Set-Cookie": sessionCookie("", 0) })
}

// ---- Pages ----

/**
 * How much of Earned came from new customers and how much from renewals. Shown for subscriptions,
 * and for any product with renewals.
 */
function earnedSplit(t: Terms, s: ProductSummary): string[][] {
  const subscription = productConfig(t.product)?.sale === "subscription"
  if (!subscription && s.renewals.lifetime === 0 && s.renewals.month === 0) return []
  const part = (label: string, of: (period: "month" | "lifetime") => number) => [
    `<span class="muted">${label}</span>`,
    money(of("month"), s.currency),
    money(of("lifetime"), s.currency),
  ]
  return [
    part("from new customers", (period) => s[period].earned - s.renewals[period]),
    part("from renewals", (period) => s.renewals[period]),
  ]
}

async function overview(env: Env, partner: SessionPartner, flash: string): Promise<Response> {
  const month = monthStart()
  const products = await productSummaries(env, partner.id, month)
  const monthName = new Date(month).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })
  const split = products.some(({ terms, rows }) => rows.some((s) => earnedSplit(terms, s).length > 0))
  const cards = products.map(
    ({
      terms: t,
      rows,
    }) => `<div class="card"><h2>${esc(productName(t.product))} <span class="muted">· ${esc(payLabel(t))}</span></h2>
${rows
  .map(
    (s) =>
      table(
        ["", monthName, "Lifetime"],
        [
          ["Referrals", String(s.month.referrals), String(s.lifetime.referrals)],
          ["Paid sales", String(s.month.paid_sales), String(s.lifetime.paid_sales)],
          ["Earned", money(s.month.earned, s.currency), money(s.lifetime.earned, s.currency)],
          ...earnedSplit(t, s),
          ["Paid out", money(s.month.paid_out, s.currency), money(s.lifetime.paid_out, s.currency)],
        ],
        [1, 2],
      ) + `<p>Held: ${money(s.held, s.currency)} · Payable: ${money(s.payable, s.currency)}</p>`,
  )
  .join("")}
</div>`,
  )
  return render(
    "Overview",
    `${flash}
<h1>Hi, ${esc(partner.name)}</h1>
<div class="cards">${cards.join("")}</div>
<p class="muted">Referrals are new paying customers. Earned is after refunds${split ? ", and renewals are a customer's payments after their first" : ""}. Held commissions become payable when their hold ends (see <a href="/portal/links">Your links</a>).</p>
<form method="post" action="/portal/logout"><button class="secondary">Sign out</button></form>`,
  )
}

async function linksPage(env: Env, partner: SessionPartner, flash: string): Promise<Response> {
  const [code, terms, { results: currencies }] = await Promise.all([
    liveCode(env, partner.id),
    termsFor(env, partner.id),
    env
      .DB!.prepare("SELECT DISTINCT currency FROM commissions WHERE partner_id = ? ORDER BY currency")
      .bind(partner.id)
      .all<{ currency: string }>(),
  ])
  if (!code)
    return render(
      "Your links",
      `${flash}<h1>Your links</h1><p class="msg err">Your account has no live code. Reply to your welcome email and we'll sort it out.</p>`,
    )
  const products = offeredProducts().map(([, p]) => p)
  const sections = products.map((product, i) => {
    const link = referralLink(product, code)
    const blurb = `${product.blurb} ${link}`.trim()
    const samples = (product.samples ?? []).map((sample, n) => {
      const id = `sample-${i}-${n}`
      return `<label class="muted" for="${id}">More wording${product.samples!.length > 1 ? ` (${n + 1})` : ""}</label>
<div class="copy"><textarea id="${id}" readonly rows="4">${esc(`${sample.trim()} ${link}`)}</textarea><button type="button" data-copy="${id}">Copy</button></div>`
    })
    return `<div class="card"><h2>${esc(product.name)}</h2>
<label class="muted" for="link-${i}">Link</label>
<div class="copy"><input id="link-${i}" readonly value="${esc(link)}"><button type="button" data-copy="link-${i}">Copy</button></div>
<label class="muted" for="blurb-${i}">For a newsletter or show notes</label>
<div class="copy"><textarea id="blurb-${i}" readonly rows="4">${esc(blurb)}</textarea><button type="button" data-copy="blurb-${i}">Copy</button></div>
${samples.join("\n")}</div>`
  })
  const { note, files = [] } = program().materials ?? {}
  // Plain links: the pages load no image from another site, so a file is opened, not shown.
  const materials =
    note || files.length
      ? `<h2>Logos and other materials</h2>${note ? `<p>${esc(note)}</p>` : ""}${
          files.length
            ? `<ul>${files.map((f) => `<li><a href="${esc(f.url)}" rel="noopener noreferrer" target="_blank">${esc(f.label)}</a></li>`).join("")}</ul>`
            : ""
        }`
      : ""
  return render(
    "Your links",
    `${flash}
<h1>Your links</h1>
<p>Your code is <code>${esc(code.toUpperCase())}</code>. Any page on ${products.length === 1 ? "the site" : products.length === 2 ? "either site" : "any of the sites"} works with <code>?ref=${esc(code)}</code> on the end,
and a reader who arrives through your link is credited to you for ${cookieDays()} days.</p>
<div class="cards">${sections.join("")}</div>
<p>To see which of your posts, emails or videos bring sales, make a link for each one under <a href="/portal/campaigns">Campaigns</a>.</p>
${materials}
<h2>The terms</h2>
<ul>${[...terms.map(termsText), ...commonTerms(currencies.map((c) => c.currency))].map((t) => `<li>${esc(t)}</li>`).join("")}</ul>`,
  )
}

async function campaignsPage(env: Env, partner: SessionPartner, url: URL, flash: string): Promise<Response> {
  const range = dateRange(url.searchParams)
  const [main, campaigns, stats] = await Promise.all([
    liveCode(env, partner.id),
    campaignsOf(env, partner.id),
    campaignStats(env, { partnerId: partner.id, ...range }),
  ])
  const products = offeredProducts()
  const live = campaigns.filter((c) => c.disabled_at === null)
  const archived = campaigns.filter((c) => c.disabled_at !== null)
  const cards = live.map((c, i) => {
    const links = products.map(([, product], n) => {
      const id = `campaign-${i}-${n}`
      return `<label class="muted" for="${id}">${products.length > 1 ? `${esc(product.name)} link` : "Link"}</label>
<div class="copy"><input id="${id}" readonly value="${esc(referralLink(product, c.code))}"><button type="button" data-copy="${id}">Copy</button></div>`
    })
    return `<div class="card"><h2>${campaignName({ ...c, archived: false })}</h2>
${links.join("\n")}
<form method="post" action="/portal/campaigns/archive"><input type="hidden" name="code" value="${esc(c.code)}"><button class="secondary">Archive</button></form></div>`
  })
  const archivedRows = archived.map((c) => [
    esc(c.campaign),
    `<code>${esc(c.code)}</code>`,
    esc(day(c.disabled_at)),
    `<form method="post" action="/portal/campaigns/restore"><input type="hidden" name="code" value="${esc(c.code)}"><button class="secondary">Restore</button></form>`,
  ])
  const room = main ? endingRoom(main) : 0
  const form = !main
    ? `<p class="msg err">Your account has no live code. Reply to your welcome email and we'll sort it out.</p>`
    : `<form class="stack" method="post" action="/portal/campaigns">
  <label>Name <span class="muted">(for you to know it by)</span> <input name="name" required maxlength="${CAMPAIGN_NAME_MAX}" placeholder="Spring newsletter"></label>
  ${
    room >= 1
      ? `<label>Ending for its code <span class="muted">(after ${esc(main)}-, up to ${room} character${room === 1 ? "" : "s"}; leave blank for a random code)</span> <input name="ending" maxlength="${room}" pattern="[A-Za-z0-9_\\-]+" placeholder="spring"></label>`
      : `<p class="muted">Your code is too long to add an ending to, so the campaign gets a random code, like campaign-7k2m9qxa4c.</p>`
  }
  <button>Make the campaign</button>
</form>`
  return render(
    "Campaigns",
    `${flash}
<h1>Campaigns</h1>
<p>A campaign is a link of its own for one place you post it: a newsletter issue, a video, your profile. Sales by it are credited to you like any other,
and counted on their own here, so you can see what works.</p>
<h2>Results <span class="muted">${range.from || range.to ? "in the dates shown" : "so far"}</span></h2>
<p>${rangeForm("/portal/campaigns", url.searchParams)}</p>
${campaignTable(stats)}
<p class="muted">New customers are counted for the link their first payment came by, and Earned is after refunds, each on the day it was taken off. Sales by your plain link are under No campaign.
Where clicks are counted, conversion is new customers for each click; it is approximate, since a reader may click in one month and buy in the next.
It is left out where a new customer typed a promotion code, who may not have clicked.</p>
<h2>Your campaigns</h2>
${cards.length ? `<div class="cards">${cards.join("")}</div>` : `<p class="muted">None yet.</p>`}
<h2>A new campaign</h2>
${form}
<p class="muted">Only you and ${esc(program().company)} see a campaign's name, unless you let a connected site read your campaigns or give someone a feed token. The ending is part of the link, so readers can see it.
Copy each link from this page: a code typed by hand that isn't one of yours credits nobody.</p>
${
  archivedRows.length
    ? `<h2>Archived</h2>
<p class="muted">Links you have already posted still credit you.</p>
${table(["Name", "Code", "Archived", ""], archivedRows)}`
    : ""
}`,
  )
}

async function newCampaign(env: Env, partner: SessionPartner, name: string, ending: string): Promise<Response> {
  const made = await makeCampaign(env, partner, name, ending)
  // Signed out since the request was let in.
  if (!made) return new Response("Forbidden", { status: 403 })
  return "error" in made
    ? back("/portal/campaigns", "err", made.error)
    : back("/portal/campaigns", "msg", `Made. Its code is ${made.code}, and its links are below.`)
}

async function setArchived(env: Env, partner: SessionPartner, code: string, archive: boolean): Promise<Response> {
  const changed = await archiveCampaign(env, partner, code, archive)
  const [msg, err] = archive
    ? ["Archived. Its links still credit you.", "That campaign was already archived."]
    : [
        "Restored. It is back among your campaigns.",
        "That campaign couldn't be restored. Archive another first if you have as many as an account can hold.",
      ]
  return changed ? back("/portal/campaigns", "msg", msg) : back("/portal/campaigns", "err", err)
}

const referralCells = (r: Referral) => [
  esc(day(r.paid_at)),
  esc(productName(r.product)),
  esc(r.plan),
  money(r.amount_cents, r.currency),
  `<span class="state-${esc(r.state)}">${esc(stateLabel(r))}</span>`,
  `<a href="/portal/referrals/${esc(r.id)}">Details</a>`,
]

const downloadForm = (action: string) => `<form class="inline" method="get" action="${action}">
  <label class="muted">From <input type="date" name="from"></label>
  <label class="muted">To <input type="date" name="to"></label>
  <button class="secondary">Download CSV</button></form>`

async function referralsPage(env: Env, partner: SessionPartner, url: URL): Promise<Response> {
  const payout = url.searchParams.get("payout")
  // A single payout is shown in full, so it can be checked against what PayPal paid.
  const rows = await referralsFor(env, partner.id, {
    campaign: true,
    ...(payout ? { payoutId: payout } : { limit: 500 }),
  })
  const headers = ["Date", "Product", "Plan", "Amount", "State", ""]
  const cells = rows.map(referralCells)
  // Partners who don't use campaigns don't get the column.
  const campaigns = rows.some((r) => r.campaign != null)
  if (campaigns) {
    headers.splice(2, 0, "Campaign")
    rows.forEach((r, i) => cells[i]!.splice(2, 0, esc(r.campaign ?? "")))
  }
  return render(
    "Referrals",
    `<h1>Referrals${payout ? ` <span class="muted">in payout ${esc(payout)}</span>` : ""}</h1>
<p class="muted">One row per payment that named your code${payout ? "" : ", newest first (the latest 500; the CSV has them all)"}.
We never show who the customer was.</p>
<p>${downloadForm("/portal/referrals.csv")}</p>
${table(headers, cells, [headers.indexOf("Amount")])}`,
  )
}

/** Never names the customer. Leaves out the tax they paid, which would show where they are. */
async function referralPage(env: Env, partner: SessionPartner, id: string): Promise<Response> {
  const r = await referralDetail(env, partner.id, id)
  if (!r) return new Response("Not found", { status: 404 })
  return render(
    "Commission",
    `${referralView(r)}
<p class="muted">We never show who the customer was. <a href="/portal/referrals">All referrals</a></p>`,
  )
}

async function payoutsPage(env: Env, partner: SessionPartner): Promise<Response> {
  const payouts = await payoutsFor(env, partner.id)
  const rows = payouts.map((p) => [
    esc(day(p.paid_at)),
    money(p.amount_cents, p.currency),
    esc(p.paypal_ref),
    `<a href="/portal/referrals?payout=${encodeURIComponent(p.id)}">${p.commissions} commission${p.commissions === 1 ? "" : "s"}</a>`,
  ])
  return render(
    "Payouts",
    `<h1>Payouts</h1>
<p class="muted">${partner.paypal_email ? `Payments through PayPal go to ${esc(partner.paypal_email)}. ` : ""}The reference is the payment's transaction id in PayPal, or the name we gave a group of payments with your partner number after it.</p>
<p>${downloadForm("/portal/payouts.csv")}</p>
${table(["Date", "Amount", "Reference", "Covers"], rows, [1])}`,
  )
}

async function referralsCsv(env: Env, partner: SessionPartner, url: URL): Promise<Response> {
  const rows = await referralsFor(env, partner.id, { campaign: true, ...dateRange(url.searchParams) })
  return csv(
    "referrals.csv",
    // Add new columns at the end, so partners' spreadsheets keep working.
    ["id", "date", "product", "plan", "amount", "currency", "state", "payable_from", "payout_id", "campaign"],
    rows.map((r) => [
      r.id,
      day(r.paid_at),
      r.product,
      r.plan,
      toSpreadsheetNumber(r.amount_cents, r.currency),
      r.currency.toUpperCase(),
      stateText(r.state, r.reversed_reason),
      day(r.payable_at),
      r.payout_id,
      r.campaign ?? null,
    ]),
  )
}

async function payoutsCsv(env: Env, partner: SessionPartner, url: URL): Promise<Response> {
  const rows = await payoutsFor(env, partner.id, dateRange(url.searchParams))
  return csv(
    "payouts.csv",
    ["id", "date", "amount", "currency", "paypal_reference", "commissions"],
    rows.map((p) => [
      p.id,
      day(p.paid_at),
      toSpreadsheetNumber(p.amount_cents, p.currency),
      p.currency.toUpperCase(),
      p.paypal_ref,
      p.commissions,
    ]),
  )
}

/** Live feed tokens per partner. */
export const MAX_FEED_TOKENS = 10
/** Tokens a partner can create per day, revoked ones included. Each one sends an email. */
export const FEED_TOKENS_PER_DAY = 20
const FEED_TOKEN_LABEL_MAX = 40

/** The Account page. `fresh` is a token this request created, shown this once. */
async function accountPage(
  env: Env,
  origin: string,
  partner: SessionPartner,
  flash: string,
  fresh?: { token: string; label: string },
): Promise<Response> {
  const { results: tokens } = await env
    .DB!.prepare(
      `SELECT substr(token_hash, 1, 16) AS ref, label, created_at, last_used_at FROM feed_tokens
       WHERE partner_id = ? AND revoked_at IS NULL ORDER BY created_at, token_hash`,
    )
    .bind(partner.id)
    .all<{ ref: string; label: string; created_at: string; last_used_at: string | null }>()
  const freshSection = fresh
    ? `<p class="msg">Your new feed token, ${esc(fresh.label)}. Copy it now: it won't be shown again.</p>
<div class="copy"><input id="feed-token" class="token" readonly value="${esc(fresh.token)}" aria-label="Your new feed token"><button type="button" data-copy="feed-token">Copy</button></div>`
    : ""
  const list = tokens.length
    ? table(
        ["Token", "Created", "Last used", ""],
        tokens.map((t) => [
          esc(t.label),
          esc(day(t.created_at)),
          t.last_used_at ? esc(day(t.last_used_at)) : "not used yet",
          `<form method="post" action="/portal/feed-token/revoke"><input type="hidden" name="ref" value="${esc(t.ref)}"><button class="secondary">Revoke</button></form>`,
        ]),
      )
    : `<p class="muted">No token yet.</p>`
  return render(
    "Account",
    `${flash}
<h1>Account</h1>
<form class="stack" method="post" action="/portal/account">
  <label>Name <input name="name" value="${esc(partner.name)}" required maxlength="200"></label>
  <label>Email <span class="muted">(sign-in and contact)</span> <input name="email" type="email" value="${esc(partner.email)}" required></label>
  <label>PayPal email <span class="muted">(where payouts go)</span> <input name="paypal_email" type="email" value="${esc(partner.paypal_email ?? "")}"></label>
  <button>Save</button>
</form>
${await pendingEmailChange(env, partner.id)}${await agreementSection(env, partner.id)}<h2>Feed</h2>
<p class="muted">For a script or a dashboard that tracks several programs: <code>GET /feed/v1/summary</code>,
<code>GET /feed/v1/campaigns</code> and <code>GET /feed/v1/commissions</code> on this site, with <code>Authorization: Bearer &lt;token&gt;</code>.
The fields are listed on <a href="${esc(siteUrl(env, `${programPath()}#feed`))}">the partner program page</a>.
Give each thing that reads the feed a token of its own, so one can be revoked without stopping the others.</p>
${freshSection}
${list}
<form class="stack" method="post" action="/portal/feed-token">
  <label>A new token, named for what will use it <input name="label" required maxlength="${FEED_TOKEN_LABEL_MAX}" placeholder="My dashboard"></label>
  <button class="secondary">Create a token</button>
</form>
${await connectSection(env, origin, partner)}`,
  )
}

/**
 * Lets a partner who mistyped a new sign-in email withdraw it: until then, whoever gets that email
 * could take over the account. It goes by the request and doesn't name the address, because no link
 * is sent to one another partner uses, and the page mustn't give that away.
 */
async function pendingEmailChange(env: Env, partnerId: number): Promise<string> {
  const pending = await env
    .DB!.prepare(
      `SELECT 1 AS pending FROM email_change_requests q WHERE q.partner_id = ?1 AND q.requested_at > ?2
         AND NOT EXISTS (SELECT 1 FROM login_links l WHERE l.partner_id = ?1 AND l.purpose = 'email_change'
           AND l.used_at >= q.requested_at) LIMIT 1`,
    )
    .bind(partnerId, new Date(Date.now() - EMAIL_CHANGE_TTL).toISOString())
    .first()
  return pending
    ? `<form class="stack" method="post" action="/portal/account/cancel-email">
  <p>You asked to change your sign-in email in the last 24 hours. Until you cancel it, the link sent to the new address can make the change. If you mistyped the address or changed your mind, cancel it. If you already have, that link no longer works.</p>
  <button class="secondary">Cancel the change</button>
</form>
`
    : ""
}

async function cancelEmailChange(env: Env, partner: SessionPartner): Promise<Response> {
  await env
    .DB!.prepare("DELETE FROM login_links WHERE partner_id = ? AND purpose = 'email_change' AND used_at IS NULL")
    .bind(partner.id)
    .run()
  return back("/portal/account", "msg", "Cancelled. No link sent to a new address works any more.")
}

/** Name and PayPal email change at once. A new sign-in email takes effect when the link sent to it is used. */
async function saveAccount(
  env: Env,
  ctx: ExecutionContext,
  origin: string,
  partner: SessionPartner,
  field: (k: string) => string,
): Promise<Response> {
  const fields = partnerFields(field)
  if (!fields) return back("/portal/account", "err", PARTNER_FIELDS_HELP)
  const { name, email, paypal } = fields
  // Each change sends two emails. Refused whole, so that no change goes unannounced.
  if (paypal !== partner.paypal_email && !(await underRateLimit(env.LOGIN_LIMITER, `paypal:${partner.id}`)))
    return back(
      "/portal/account",
      "err",
      "Not saved: that's too many PayPal email changes. Wait a minute and try again.",
    )
  // A new PayPal email is held for a week, and the partner and admin are told, so a stolen session
  // can't redirect a payout unnoticed. The address from before the hold is kept for the admin to
  // restore. Compare with the row as it is when written, because the admin may have just restored
  // it.
  const stamp = now()
  const saved = await env
    .DB!.prepare(
      `UPDATE partners SET name = ?1, paypal_email = ?2,
         paypal_previous_email = CASE WHEN paypal_email IS ?2 THEN paypal_previous_email
           WHEN paypal_changed_at IS NULL OR paypal_changed_at <= ?4 THEN paypal_email ELSE paypal_previous_email END,
         paypal_changed_at = CASE WHEN paypal_email IS ?2 THEN paypal_changed_at ELSE ?3 END
       WHERE id = ?5 AND ${liveSession("?6", "?5", "?3")}
       RETURNING paypal_changed_at IS ?3 AS paypal_changed`,
    )
    .bind(
      name,
      paypal,
      stamp,
      new Date(Date.parse(stamp) - PAYPAL_CHANGE_HOLD_MS).toISOString(),
      partner.id,
      partner.session,
    )
    .first<{ paypal_changed: number }>()
  // The session ended after this request was let in: answer as for any signed-out POST.
  if (!saved) return new Response("Forbidden", { status: 403 })
  if (saved.paypal_changed) {
    const change = paypal ? `PayPal email: now ${paypal} (payouts to it start in 7 days)` : "PayPal email: removed"
    runAfterResponse(
      ctx,
      "[portal] PayPal change notice",
      sendEmail(env, accountChangedEmail(partner.email, name, [change], env.ADMIN_EMAIL)),
    )
    if (env.ADMIN_EMAIL) {
      runAfterResponse(
        ctx,
        "[portal] PayPal change admin notice",
        sendEmail(env, accountChangedEmail(env.ADMIN_EMAIL, name, [`${partner.email}: ${change}`])),
      )
    }
  }
  if (email === partner.email) return back("/portal/account", "msg", "Saved.")

  // Capped per day, or the form could be used to email anyone. Requests that send nothing count
  // too, so the cap doesn't reveal who is a partner.
  const tooMany = () =>
    back(
      "/portal/account",
      "err",
      "Saved, but that's too many sign-in email changes for now. Try the email again tomorrow.",
    )
  // Check the burst limit first, so a request it refuses doesn't use up the daily cap.
  if (!(await underRateLimit(env.LOGIN_LIMITER, `partner:${partner.id}`))) return tooMany()
  // Stored before the answer, so that a cancellation can't miss the link; only its email waits.
  const change = await requestEmailChange(
    env,
    partner,
    origin,
    email,
    { ttlMs: EMAIL_CHANGE_TTL, perDay: EMAIL_CHANGES_PER_DAY },
    (link) => confirmEmailEmail(email, name, link),
  )
  if (!change) return tooMany()
  const sentMsg = `Saved. To make ${email} your sign-in email, open the link we just sent there (within 24 hours).`
  // The same answer when another partner uses the address, and no email is sent, so the form doesn't
  // reveal who is a partner.
  runAfterResponse(ctx, "[portal] email change link", change.send)
  return back("/portal/account", "msg", sentMsg)
}

/** Live token names are unique per partner, so reloading the page can't create a second one. */
async function newFeedToken(env: Env, origin: string, partner: SessionPartner, given: string): Promise<Response> {
  const label = given.replace(/\s+/g, " ").trim()
  // Reject control and format characters: a zero-width one would let two names look identical.
  if (!label || label.length > FEED_TOKEN_LABEL_MAX || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(label)) {
    return back("/portal/account", "err", `Give the token a name, up to ${FEED_TOKEN_LABEL_MAX} characters.`)
  }
  const { token, hash } = await newToken()
  const at = Date.now()
  try {
    // One statement counts, checks the session and inserts, so concurrent requests can't exceed a
    // cap.
    const made = await env
      .DB!.prepare(
        `INSERT INTO feed_tokens (token_hash, partner_id, created_at, label) SELECT ?1, ?2, ?3, ?4
         WHERE (SELECT COUNT(*) FROM feed_tokens WHERE partner_id = ?2 AND revoked_at IS NULL) < ?5
           AND (SELECT COUNT(*) FROM feed_tokens WHERE partner_id = ?2 AND created_at > ?6) < ?7
           AND ${liveSession("?8", "?2", "?3")}`,
      )
      .bind(
        hash,
        partner.id,
        new Date(at).toISOString(),
        label,
        MAX_FEED_TOKENS,
        new Date(at - DAY_MS).toISOString(),
        FEED_TOKENS_PER_DAY,
        partner.session,
      )
      .run()
    if (made.meta.changes === 0) {
      // The session ended meanwhile: answer as for any signed-out POST.
      if (!(await currentPartnerBySession(env, partner.session))) return new Response("Forbidden", { status: 403 })
      const live = await env
        .DB!.prepare("SELECT COUNT(*) AS n FROM feed_tokens WHERE partner_id = ? AND revoked_at IS NULL")
        .bind(partner.id)
        .first<{ n: number }>()
      return back(
        "/portal/account",
        "err",
        (live?.n ?? 0) >= MAX_FEED_TOKENS
          ? `You have ${MAX_FEED_TOKENS} live tokens, which is the limit. Revoke one first.`
          : "That's too many new tokens for one day. Try again tomorrow.",
      )
    }
  } catch (err) {
    if (isUniqueViolation(err)) {
      return back(
        "/portal/account",
        "err",
        `A token called "${label}" already exists, so no new one was created. Revoke it first, or pick another name.`,
      )
    }
    throw err
  }
  // A token outlives the session that made it, so the partner is told, and the token is deleted if
  // that email fails. The token's name is left out because it is free text and the email comes from
  // the program.
  const told = await sendEmail(
    env,
    accountChangedEmail(
      partner.email,
      partner.name,
      [
        "A feed token was made. It can read your earnings until you revoke it on the portal's Account page, where your tokens are listed.",
      ],
      env.ADMIN_EMAIL,
    ),
  )
  if (!told) {
    await env.DB!.prepare("DELETE FROM feed_tokens WHERE token_hash = ?").bind(hash).run()
    return back(
      "/portal/account",
      "err",
      "The token wasn't created because the notification email couldn't be sent. Try again later.",
    )
  }
  // Rendered in the POST response. The token is never stored or put in a URL.
  return accountPage(env, origin, partner, "", { token, label })
}

/** Revokes one live token, found by a prefix of its stored hash. */
async function revokeFeedToken(env: Env, partner: SessionPartner, ref: string): Promise<Response> {
  const revoked = /^[0-9a-f]{16}$/.test(ref)
    ? await env
        .DB!.prepare(
          "UPDATE feed_tokens SET revoked_at = ?1 WHERE partner_id = ?2 AND revoked_at IS NULL AND substr(token_hash, 1, 16) = ?3",
        )
        .bind(now(), partner.id, ref)
        .run()
    : null
  return revoked?.meta.changes
    ? back("/portal/account", "msg", "Token revoked. Whatever was using it can no longer read the feed.")
    : back("/portal/account", "err", "That token was already revoked.")
}

function script(): Response {
  const js = `document.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-copy]")
  if (!b) return
  const el = document.getElementById(b.dataset.copy)
  navigator.clipboard.writeText(el.value).then(() => { const t = b.textContent; b.textContent = "Copied"; setTimeout(() => (b.textContent = t), 1500) },
    () => { el.select() })
})
`
  return new Response(js, {
    headers: {
      "Content-Type": "text/javascript; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  })
}
