/**
 * The partner portal, /portal/*.
 *
 *   GET  /portal/login              Ask for a sign-in link
 *   POST /portal/login              Email one; the answer is the same for any address
 *   GET  /portal/login/:token       A "Sign in" button, so a mail scanner opening the link doesn't spend it
 *   POST /portal/login/:token       Spend the link and start a 30-day session
 *   POST /portal/logout
 *   GET  /portal                    Overview: this month and lifetime, per product
 *   GET  /portal/links              Code, links, a blurb per product, the terms
 *   GET  /portal/referrals[.csv]    One row per commission, no customer identities
 *   GET  /portal/referrals/:id      How one commission was worked out
 *   GET  /portal/payouts[.csv]
 *   GET  /portal/account            Name, emails, feed tokens
 *   POST /portal/account
 *   POST /portal/feed-token         Create a named feed token, shown once
 *   POST /portal/feed-token/revoke
 *   GET  /portal/connect/:token     A site asks to show the partner's earnings (connect.ts)
 *   POST /portal/connect/:token     Approve it
 *   POST /portal/connect/revoke     Disconnect a site
 *   GET  /portal/app.js             Copy buttons
 *
 * Every POST must come from this origin; the SameSite=Lax cookie is not relied on for that.
 */

import { accountChangedEmail, confirmEmailEmail, loginLinkEmail, sendEmail } from "./email"
import { program, programName, cookieDays, offeredProducts, productConfig, productName, programPath } from "./config"
import { approvalPage, approve, connectSection, disconnect } from "./connect"
import { isUniqueViolation } from "./d1"
import { siteUrl, type Env, type ExecutionContext } from "./env"
import { underRateLimit, runAfterResponse, clientIp, json, readForm } from "./http"
import { toUnits } from "./money"
import { PARTNER_FIELDS_HELP, PAYPAL_CHANGE_HOLD_MS, foldEmail, partnerFields, validEmail } from "./partner-fields"
import { DAY_MS, MINUTE_MS, now } from "./time"
import { TOKEN_PATTERN, newToken, sha256Hex } from "./tokens"
import { back, banner, day, errorPage, esc, money, page, percent, redirect, stateLabel, stateText, table } from "./html"
import { minimumPayout } from "./commissions"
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
  sendLoginLink,
  termsFor,
  type ProductSummary,
  type SessionPartner,
  type Referral,
  type ReferralDetail,
  type Terms,
} from "./partner-data"

const COOKIE = "__Host-partner_session"
const TOKEN = new RegExp(`^${TOKEN_PATTERN}$`)
const LINK_PATH = new RegExp(`^/portal/login/(${TOKEN_PATTERN})$`)
const CONNECT_PATH = new RegExp(`^/portal/connect/(${TOKEN_PATTERN})$`)
const REFERRAL_PATH = /^\/portal\/referrals\/(c_[0-9a-f]{16})$/
const LOGIN_LINK_TTL = 15 * MINUTE_MS
/** Minimum gap between sign-in emails. Under LOGIN_LINK_TTL, so a working link is always in the inbox. */
const SIGN_IN_EMAIL_GAP = 5 * MINUTE_MS
/** How long the link confirming a new sign-in email works. */
const EMAIL_CHANGE_TTL = 1 * DAY_MS
/** Confirmation emails a partner can send to new addresses per day. */
const EMAIL_CHANGES_PER_DAY = 5
const SESSION_TTL = 30 * DAY_MS

const NAV: [string, string][] = [
  ["/portal", "Overview"],
  ["/portal/links", "Your links"],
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

export async function handlePortal(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (!env.DB) return json({ error: "Not configured." }, 503)
  const url = new URL(req.url)
  const path = url.pathname.replace(/\/+$/, "") || "/"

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

  if (req.method === "GET") {
    const flash = banner(req, url)
    if (path === "/portal") return overview(env, partner, flash)
    if (path === "/portal/links") return linksPage(env, partner)
    if (path === "/portal/referrals") return referralsPage(env, partner, url)
    if (path === "/portal/referrals.csv") return referralsCsv(env, partner, url)
    const referral = REFERRAL_PATH.exec(path)?.[1]
    if (referral) return referralPage(env, partner, referral)
    if (path === "/portal/payouts") return payoutsPage(env, partner)
    if (path === "/portal/payouts.csv") return payoutsCsv(env, partner, url)
    if (path === "/portal/account") return accountPage(env, url.origin, partner, flash)
  } else {
    if (path === "/portal/account") return saveAccount(env, ctx, url.origin, partner, field)
    if (path === "/portal/feed-token") return newFeedToken(env, url.origin, partner, field("label"))
    if (path === "/portal/feed-token/revoke") return revokeFeedToken(env, partner, field("ref"))
    if (path === "/portal/connect/revoke")
      return (await disconnect(env, partner.id, field("ref")))
        ? back("/portal/account", "msg", "Disconnected. That site can no longer read your earnings.")
        : back("/portal/account", "err", "That site was already disconnected.")
  }
  return new Response("Not found", { status: 404 })
}

// ---- Signing in ----

function loginPage(req: Request, env: Env, url: URL): Response {
  return render(
    "Sign in",
    `${banner(req, url)}
<h1>Partner sign-in</h1>
<p class="muted">Enter the email your partner account uses. We'll send a link that signs you in; there's no password.</p>
<form class="stack" method="post" action="/portal/login">
  <input name="email" type="email" placeholder="you@example.com" required autocomplete="email">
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
  // The lookup and the email run after the response, so neither the page nor its
  // timing reveals who is a partner. The gap between emails only spares the
  // partner's inbox: anyone can type their address, so it must never lock them out.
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
      { purpose: "sign_in" },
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

  // Spend the link, apply any email change and start the session in one
  // transaction. The later statements act only if this request spent the link:
  // the spend records this request's random session hash, so two simultaneous
  // requests can't both match it.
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
            // The old mailbox may be compromised, so end every other session and
            // void every other link, including pending email changes that could
            // switch it back. Feed tokens are revoked too: whoever held the old
            // mailbox could have made one, and its notice went there.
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

/** One product's terms as a sentence, at the partner's own rate. */
export function termsText(t: Terms): string {
  const product = productConfig(t.product)
  const name = productName(t.product)
  const share = `${percent(t.rate_bps)} of what the customer pays, before tax`
  const hold = `Each commission is held ${t.hold_days} days before it can be paid out.`
  const note = product?.termsNote ? ` ${product.termsNote}` : ""
  // A product removed from the config has no sale kind; go by whether its terms have a month limit.
  const subscription = product ? product.sale === "subscription" : t.months !== null
  if (!subscription)
    return `${name}: ${share}, once, on each ${product?.item ? `${product.item} sold` : "sale"}. ${hold}${note}`
  if (!t.months)
    return `${name}: ${share}, on every subscription payment for as long as each subscription you refer lasts. ${hold}${note}`
  // The window is per customer, not per subscription (see recordSale).
  const span = t.months === 1 ? "month" : `${t.months} months`
  return `${name}: ${share}, on every subscription payment in the ${span} from that customer's first commissioned payment. A customer who cancels and comes back does not start a new ${span}. ${hold}${note}`
}

/**
 * The terms every product shares, with the payout minimum in each currency the
 * partner earns in. With no currencies (the public page, or a partner with no
 * sales yet) the US dollar minimum is given as an example.
 */
export function commonTerms(currencies: string[]): string[] {
  const minima = currencies.map((c) => money(minimumPayout(c), c))
  const threshold =
    minima.length === 0
      ? `once your payable balance reaches the minimum (${money(minimumPayout("usd"), "usd")} for sales in US dollars)`
      : minima.length === 1
        ? `once your payable balance reaches ${minima[0]}`
        : `once your payable balance in a currency reaches its minimum (${minima.join(", ")})`
  return [
    "The hold lets refunds and chargebacks settle. A refund or chargeback takes back the same share of the commission as it does of the payment; if it was already paid out, the difference comes off your next payout.",
    `Payouts are monthly, through PayPal, ${threshold}. Smaller balances roll over.`,
    "Buying through your own link doesn't earn a commission.",
  ]
}

/**
 * Two rows under Earned, saying how much of it came from new customers and how much from renewals.
 * For a subscription, and for any product that has earned on a customer's later payment.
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
    }) => `<div class="card"><h2>${esc(productName(t.product))} <span class="muted">· ${percent(t.rate_bps)}</span></h2>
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

async function linksPage(env: Env, partner: SessionPartner): Promise<Response> {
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
      `<h1>Your links</h1><p class="msg err">Your account has no live code. Reply to your welcome email and we'll sort it out.</p>`,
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
    `<h1>Your links</h1>
<p>Your code is <code>${esc(code.toUpperCase())}</code>. Any page on ${products.length === 1 ? "the site" : products.length === 2 ? "either site" : "any of the sites"} works with <code>?ref=${esc(code)}</code> on the end,
and a reader who arrives through your link is credited to you for ${cookieDays()} days.</p>
<div class="cards">${sections.join("")}</div>
${materials}
<h2>The terms</h2>
<ul>${[...terms.map(termsText), ...commonTerms(currencies.map((c) => c.currency))].map((t) => `<li>${esc(t)}</li>`).join("")}</ul>`,
  )
}

const referralCells = (r: Referral) => [
  esc(day(r.paid_at)),
  esc(productName(r.product)),
  esc(r.plan),
  money(r.amount_cents, r.currency),
  `<span class="state-${esc(r.state)}">${esc(stateLabel(r))}</span>`,
  `<a href="/portal/referrals/${esc(r.id)}">Details</a>`,
]

/** Parses ?from= and ?to= (YYYY-MM-DD, both inclusive) into ISO instants for the queries. */
function range(url: URL): { from?: string; to?: string } {
  const date = (k: string) => {
    const v = url.searchParams.get(k) ?? ""
    return /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? new Date(v) : null
  }
  const from = date("from")
  const to = date("to")
  return { from: from?.toISOString(), to: to ? new Date(to.getTime() + DAY_MS).toISOString() : undefined }
}

const rangeForm = (action: string) => `<form class="inline" method="get" action="${action}">
  <label class="muted">From <input type="date" name="from"></label>
  <label class="muted">To <input type="date" name="to"></label>
  <button class="secondary">Download CSV</button></form>`

async function referralsPage(env: Env, partner: SessionPartner, url: URL): Promise<Response> {
  const payout = url.searchParams.get("payout")
  // A single payout is shown in full, so it can be checked against what PayPal paid.
  const rows = await referralsFor(env, partner.id, payout ? { payoutId: payout } : { limit: 500 })
  return render(
    "Referrals",
    `<h1>Referrals${payout ? ` <span class="muted">in payout ${esc(payout)}</span>` : ""}</h1>
<p class="muted">One row per payment that named your code${payout ? "" : ", newest first (the latest 500; the CSV has them all)"}.
We never show who the customer was.</p>
<p>${rangeForm("/portal/referrals.csv")}</p>
${table(["Date", "Product", "Plan", "Amount", "State", ""], rows.map(referralCells), [3])}`,
  )
}

/** What became of a commission, as a sentence. `r` is a sale. */
function outcome(r: ReferralDetail): string {
  const paidOut = `Paid out${r.payout_at ? ` on ${esc(day(r.payout_at))}` : ""}, in <a href="/portal/referrals?payout=${encodeURIComponent(r.payout_id ?? "")}">payout ${esc(r.payout_id)}</a>.`
  if (r.reversed_reason === "outside_window") {
    const span =
      r.window_months === null ? "the time we pay for" : r.window_months === 1 ? "a month" : `${r.window_months} months`
    const late = `This payment came more than ${span} after the customer's first commissioned payment, so it earns nothing.`
    // Stripe can report the customer's first payment last. A sale paid out by then stays paid, and an
    // adjustment takes the money back (closeWindow in commissions.ts).
    return r.state === "paid"
      ? `${paidOut} ${late} We found that out after paying you, so the payout stands and an adjustment takes the commission back.`
      : late
  }
  // Past its date and still held: the daily run hasn't come yet, or it waits on an unclear refund total
  // (unclearRefundTotals in commissions.ts).
  if (r.state === "held" && r.payable_at <= now())
    return `Its hold ended on ${esc(day(r.payable_at))}. It becomes payable at the next daily update, or once a refund or dispute on the payment has been confirmed.`
  if (r.state === "held")
    return `Held until ${esc(day(r.payable_at))}, so that a refund or chargeback can settle first. Then it becomes payable.`
  if (r.state === "payable") return "Payable: it goes out with your next payout, once your balance reaches the minimum."
  if (r.state === "paid") return paidOut
  if (r.reversed_reason === "refund") return "The customer's payment was refunded in full, so it earns nothing."
  if (r.reversed_reason === "dispute")
    // The ledger gives the same reason to a dispute still open and one that was lost.
    return "The customer disputed the payment with their bank and the money was taken back, so it earns nothing. If a dispute that is still open is won, the commission comes back."
  if (r.reversed_reason === "self_referral")
    return "The purchase was made with your own email address, and buying through your own link doesn't earn a commission."
  return "Reversed, so it earns nothing."
}

/** Why an adjustment row was made, by the name its plan carries (see commissions.ts). */
const ADJUSTMENT_NOTES: Record<string, string> = {
  Refund: "refunded after this was paid out",
  Dispute: "disputed after this was paid out",
  Reinstated: "a refund or dispute was undone",
  "Outside window": "outside the window, after this was paid out",
  "Payout difference": "the payout sent differed from your balance; its two rows cancel out",
}

/**
 * How one commission was worked out: the amount it is a share of, the rate, and everything that
 * has changed it since. Nothing here names the customer, and the tax they paid is left out, since
 * it would say where they are.
 */
async function referralPage(env: Env, partner: SessionPartner, id: string): Promise<Response> {
  const r = await referralDetail(env, partner.id, id)
  if (!r) return new Response("Not found", { status: 404 })
  return render(
    "Commission",
    `${referralView(r)}
<p class="muted">We never show who the customer was. <a href="/portal/referrals">All referrals</a></p>`,
  )
}

/** What the page says of the commission. The admin's Test page shows it too, for a commission no partner has. */
export function referralView(r: ReferralDetail): string {
  const cash = (cents: number) => money(cents, r.currency)
  const live = (row: Referral) => (row.state === "reversed" ? 0 : row.amount_cents)
  // A sale not yet paid out is reduced in place; one already paid out keeps its amount and gains rows.
  const inPlace = live(r) - r.earned_cents
  const rate = ["Your rate when it was recorded", percent(r.rate_bps)]
  const rows = [
    ...(r.invoice
      ? [
          [
            `The customer's whole invoice, paid in ${r.invoice.payments} payments, after any discount and before tax`,
            cash(r.invoice.basis_cents),
          ],
          rate,
          ["Commission on the whole invoice", cash(r.invoice.earned_cents)],
          ["This payment's part of the invoice", cash(r.basis_cents)],
          ["This payment's share of the commission", cash(r.earned_cents)],
        ]
      : [
          ["The customer paid, after any discount and before tax", cash(r.basis_cents)],
          rate,
          ["Commission", cash(r.earned_cents)],
        ]),
    ...(inPlace === 0
      ? []
      : [
          [
            r.state === "reversed"
              ? `Reversed${r.reversed_reason ? ` (${esc(r.reversed_reason.replace("_", " "))})` : ""}`
              : "Changed by a refund or dispute of part of the payment",
            cash(inPlace),
          ],
        ]),
    ...r.adjustments.map((a) => [
      `${esc(day(a.paid_at))}: ${esc(a.plan)}${ADJUSTMENT_NOTES[a.plan] ? ` <span class="muted">(${esc(ADJUSTMENT_NOTES[a.plan])})</span>` : ""} · <span class="state-${esc(a.state)}">${esc(stateLabel(a))}</span>`,
      cash(live(a)),
    ]),
    [
      "<strong>It earns you</strong>",
      `<strong>${cash(r.adjustments.reduce((sum, a) => sum + live(a), live(r)))}</strong>`,
    ],
  ]
  return `<h1>Commission <span class="muted">of ${esc(day(r.paid_at))}</span></h1>
<p>${esc(productName(r.product))} · ${esc(r.plan)}</p>
${table(["", ""], rows, [1])}
${r.invoice ? `<p class="muted">The commission is worked out and rounded once, on the whole invoice, then divided between its payments by how much each one paid. The shares add up to it exactly, so one share can differ slightly from your rate applied to that payment alone. Each payment has its own row under Referrals.</p>` : ""}
<p>${outcome(r)}</p>
${r.window_months === null ? "" : `<p class="muted">Recorded under terms that pay on a customer's payments for ${r.window_months === 1 ? "a month" : `${r.window_months} months`} from their first.</p>`}`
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
<p class="muted">Sent through PayPal${partner.paypal_email ? ` to ${esc(partner.paypal_email)}` : ""}. The PayPal reference matches the transaction in your PayPal account.</p>
<p>${rangeForm("/portal/payouts.csv")}</p>
${table(["Date", "Amount", "PayPal reference", "Covers"], rows, [1])}`,
  )
}

/** A number written to the CSV as is, so a negative amount (a clawback) isn't escaped like a formula. */
export class Num {
  constructor(readonly text: string) {}
}

/** Formats a CSV cell. Text a spreadsheet would run as a formula gets a leading apostrophe. */
function csvCell(v: string | number | Num | null): string {
  if (v === null) return ""
  if (v instanceof Num) return v.text
  if (typeof v === "number") return String(v)
  const s = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function csv(name: string, header: string[], rows: (string | number | Num | null)[][]): Response {
  const body = [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n"
  return new Response(body, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${name}"`,
      "Cache-Control": "no-store",
    },
  })
}

/** Minor units as a decimal in the currency's own units: 3000 usd → 30.00. */
export const toSpreadsheetNumber = (cents: number, currency: string) => new Num(toUnits(cents, currency))

async function referralsCsv(env: Env, partner: SessionPartner, url: URL): Promise<Response> {
  const rows = await referralsFor(env, partner.id, range(url))
  return csv(
    "referrals.csv",
    ["id", "date", "product", "plan", "amount", "currency", "state", "payable_from", "payout_id"],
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
    ]),
  )
}

async function payoutsCsv(env: Env, partner: SessionPartner, url: URL): Promise<Response> {
  const rows = await payoutsFor(env, partner.id, range(url))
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

/** Live feed tokens per partner: enough for a script, a dashboard or two, and a spare to rotate. */
export const MAX_FEED_TOKENS = 10
/** Tokens a partner can create per day, revoked ones included. Each one emails the contact address. */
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
<div class="copy"><input id="feed-token" class="token" readonly value="${esc(fresh.token)}"><button type="button" data-copy="feed-token">Copy</button></div>`
    : ""
  const list = tokens.length
    ? `<table><thead><tr><th>Token</th><th>Created</th><th>Last used</th><th></th></tr></thead><tbody>
${tokens
  .map(
    (
      t,
    ) => `<tr><td>${esc(t.label)}</td><td>${esc(day(t.created_at))}</td><td>${t.last_used_at ? esc(day(t.last_used_at)) : "not used yet"}</td>
<td><form method="post" action="/portal/feed-token/revoke"><input type="hidden" name="ref" value="${esc(t.ref)}"><button class="secondary">Revoke</button></form></td></tr>`,
  )
  .join("\n")}
</tbody></table>`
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
<h2>Feed</h2>
<p class="muted">For a script or a dashboard that tracks several programs: <code>GET /feed/v1/summary</code> and
<code>GET /feed/v1/commissions</code> on this site, with <code>Authorization: Bearer &lt;token&gt;</code>.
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
 * Name and PayPal email change immediately. A new sign-in email takes effect only
 * when the link sent to it is used, which proves the partner can read it.
 */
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
  // A new PayPal email is not paid for a week (the admin payouts page holds it),
  // and both the contact address and the admin are told, so a stolen session
  // can't redirect a payout unnoticed. The replaced address is kept for the admin
  // to restore; over several changes in one hold, it stays the one from before the hold.
  //
  // Whether the address changed is decided against the row as it is when
  // written, not as this request read it: the admin may have restored the old
  // address in between, and putting the new one back must start a hold again.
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

  // Each change emails an address the partner chose, so they are capped per day;
  // otherwise the form is a way to mail anyone. One statement checks and records
  // the request, so concurrent requests can't exceed the cap. A request counts
  // whether or not mail is sent, so the cap doesn't reveal who is a partner.
  const tooMany = () =>
    back(
      "/portal/account",
      "err",
      "Saved, but that's too many sign-in email changes for now. Try the email again tomorrow.",
    )
  // Check the burst limit first, so a request it refuses doesn't use up the daily cap.
  if (!(await underRateLimit(env.LOGIN_LIMITER, `partner:${partner.id}`))) return tooMany()
  const db = env.DB!
  const at = new Date()
  const [{ meta: counted }, taken] = await Promise.all([
    db
      .prepare(
        `INSERT INTO email_change_requests (partner_id, requested_at) SELECT ?1, ?2
       WHERE (SELECT COUNT(*) FROM email_change_requests WHERE partner_id = ?1 AND requested_at > ?3) < ?4`,
      )
      .bind(partner.id, at.toISOString(), new Date(at.getTime() - DAY_MS).toISOString(), EMAIL_CHANGES_PER_DAY)
      .run(),
    db.prepare("SELECT 1 AS taken FROM partners WHERE email = ?").bind(email).first(),
  ])
  if (counted.changes === 0) return tooMany()
  const sentMsg = `Saved. To make ${email} your sign-in email, open the link we just sent there (within 24 hours).`
  // An address another partner uses gets no mail but the same answer, so the
  // form doesn't reveal who is a partner.
  if (taken) return back("/portal/account", "msg", sentMsg)
  runAfterResponse(
    ctx,
    "[portal] email change link",
    // No link is made if the session has ended since this request was let in.
    sendLoginLink(env, partner, origin, EMAIL_CHANGE_TTL, { purpose: "email_change", newEmail: email }, (link) =>
      confirmEmailEmail(email, name, link),
    ),
  )
  return back("/portal/account", "msg", sentMsg)
}

/**
 * Creates a feed token. Live token names are unique per partner (by index), so
 * resubmitting the form by reloading the page that showed the token can't create a second one.
 */
async function newFeedToken(env: Env, origin: string, partner: SessionPartner, given: string): Promise<Response> {
  const label = given.replace(/\s+/g, " ").trim()
  // Reject control and format characters: a zero-width one would let two names look identical.
  if (!label || label.length > FEED_TOKEN_LABEL_MAX || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(label)) {
    return back("/portal/account", "err", `Give the token a name, up to ${FEED_TOKEN_LABEL_MAX} characters.`)
  }
  const { token, hash } = await newToken()
  const at = Date.now()
  try {
    // One statement counts and inserts, so concurrent requests can't exceed
    // either cap, and re-checks the session.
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
  // A token reads the partner's earnings until revoked and outlives the session
  // that made it, so the contact address is told of each one, and the token is
  // deleted if that email can't be sent. The name is left out of the email: it
  // is free text from the form and would arrive under the program's name.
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

/** Revokes one live token, identified by a prefix of its stored hash, which reveals nothing about the token. */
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
