/**
 * The built-in program page and its thank-you page, for a company with no site of its own. Served
 * only when the config's site is this service's own address.
 */

import { agreementField } from "./agreement"
import { cookieDays, joinNames, offeredProducts, program, programPath, thanksPath } from "./config"
import { CODE_HELP } from "./codes"
import { siteOrigin, type Env } from "./env"
import { json } from "./http"
import { esc, money, page } from "./html"
import { productTerms } from "./partner-data"
import { commonTerms, isPlain, termsText } from "./terms"
import { publicTotals, type Totals } from "./totals"
import { TURNSTILE_CSP, turnstileWidget } from "./turnstile"

/** Which of the two pages a request is for, if either. */
function matchProgramPage(req: Request, env: Env): "page" | "thanks" | null {
  const url = new URL(req.url)
  if (siteOrigin(env) !== url.origin) return null
  // Match a trailing slash too: links get typed and pasted with one.
  const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/$/, "") : url.pathname
  return pathname === programPath() ? "page" : pathname === thanksPath() ? "thanks" : null
}

export const isProgramPage = (req: Request, env: Env) => matchProgramPage(req, env) !== null

let warned = false
/**
 * Logs once if programPath collides with one of the service's routes, which hides the page. It
 * can't be checked with the config, because the path is fine when the page is on another site.
 */
export function warnIfPageShadowed(req: Request, env: Env): void {
  if (warned || (req.method !== "GET" && req.method !== "HEAD") || !isProgramPage(req, env)) return
  warned = true
  console.error(
    `[config] programPath "${programPath()}" is one of this service's own routes, so the program page is not served at ${new URL(req.url).pathname}. Choose another programPath, like "/program".`,
  )
}
/** For tests. */
export const resetPageWarning = () => void (warned = false)

/** "As of June 1, 2026, we've paid 8 partners at least $12,000 in all." */
function totalsText(t: Totals): string {
  const date = new Date(t.as_of).toLocaleString("en-US", { dateStyle: "long", timeZone: "UTC" })
  // Amounts are whole units, so drop the decimals.
  const amounts = t.paid_out.map((p) => money(p.at_least, p.currency).replace(/\.0+(?=$| )/, ""))
  return `As of ${date}, we've paid ${t.partners_paid} partners at least ${joinNames(amounts)} in all.`
}

export async function handleProgramPage(req: Request, env: Env): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD")
    return json({ error: "Method not allowed." }, 405, { Allow: "GET, HEAD" })
  const { origin } = new URL(req.url)
  const company = program().company
  if (matchProgramPage(req, env) === "thanks") {
    return page(
      `Application received · ${company}`,
      `<h1>Thanks, we've got it.</h1>
<p>We read every application and will reply by email. Once you're approved, you'll get your code and a link to your partner portal.</p>
<p><a href="${esc(programPath())}">Back to the program</a></p>`,
      { nav: [], brand: `${company} Partners` },
    )
  }

  const totals = await publicTotals(env)
  const widget = turnstileWidget(env)
  const products = offeredProducts()
  const names = products.map(([, p]) => p.name)
  const cards = products.map(
    ([id, p]) => `<div class="card"><h2><a href="${esc(p.url)}">${esc(p.name)}</a></h2>
<p>${esc(termsText(productTerms(id, p)))}</p></div>`,
  )
  const earn = products.every(([id, p]) => isPlain(productTerms(id, p)))
    ? "earn a share of every sale you send"
    : "earn a commission on the customers you send"
  const sites = products.length === 1 ? "the site" : products.length === 2 ? "either site" : "any of the sites"
  return page(
    `Partner program · ${company}`,
    `<h1>${esc(company)} partner program</h1>
<p>Recommend ${esc(joinNames(names))} to your audience and ${earn}.</p>
${totals ? `<p>${totalsText(totals)}</p>\n` : ""}<div class="cards">${cards.join("")}</div>
<h2>How it works</h2>
<ul>
<li>You get one code, say <code>SARAH</code>. Add <code>?ref=sarah</code> to any page on ${sites}. A reader who arrives through your link is credited to you for ${cookieDays()} days.</li>
${commonTerms([])
  .map((t) => `<li>${esc(t)}</li>`)
  .join("\n")}
<li>Your portal shows each referral as it comes in, with no customer details.</li>
</ul>
<h2 id="apply">Apply</h2>
<p>Tell us a little about where you'd share us. We read every application and reply by email; once approved, you'll get your code and a link to your <a href="/portal">portal</a>.</p>
<form class="stack" method="post" action="/apply">
  <label>Name <input name="name" required maxlength="200" autocomplete="name"></label>
  <label>Email <input name="email" type="email" required autocomplete="email"></label>
  <label>PayPal email <span class="muted">(optional; where payouts go, if different)</span> <input name="paypal_email" type="email"></label>
  <label>Code you'd like <span class="muted">(optional. ${esc(CODE_HELP)} If it's taken, we'll pick another with you.)</span>
    <input name="code" maxlength="100" autocomplete="off" autocapitalize="characters" spellcheck="false"></label>
  <label>Where would you share us? <span class="muted">(your newsletter, podcast, site, audience size)</span>
    <textarea name="about" rows="5" maxlength="2000"></textarea></label>${agreementField()}
  <label class="hp" hidden aria-hidden="true">Leave this empty <input name="company_url" tabindex="-1" autocomplete="off"></label>${widget}
  <button>Send application</button>
</form>
<h2 id="feed">For developers: the partner feed</h2>
<p>If you track several programs, pull your numbers instead of checking the portal. Create a token on the portal's Account page, then:</p>
<pre><code>curl -H "Authorization: Bearer $TOKEN" ${esc(origin)}/feed/v1/summary
curl -H "Authorization: Bearer $TOKEN" ${esc(origin)}/feed/v1/campaigns
curl -H "Authorization: Bearer $TOKEN" ${esc(origin)}/feed/v1/terms
curl -H "Authorization: Bearer $TOKEN" "${esc(origin)}/feed/v1/commissions?limit=100"</code></pre>
<p>Amounts are in cents, with a <code>currency</code>. Fields are fixed for <code>v1</code>; a change would be <code>/feed/v2/</code>.</p>
<ul>
<li><code>summary</code>: <code>generated_at</code>, <code>month_start</code>, and <code>products[]</code>, each with <code>product</code>, <code>name</code>,
<code>terms</code> (<code>rate_bps</code>, <code>months</code>, <code>hold_days</code>), <code>currency</code>, <code>lifetime</code> and <code>month</code>
(<code>referrals</code>, <code>paid_sales</code>, <code>earned</code>, <code>paid_out</code>), <code>held</code>, <code>payable</code>.</li>
<li><code>terms</code>: <code>generated_at</code>, and <code>products[]</code>, each with <code>product</code>, <code>name</code>, <code>sale</code> and your
<code>terms</code>: <code>rate_bps</code> or <code>amounts</code> (a fixed amount for each currency), <code>months</code> or <code>payments</code> (how many of a customer's
payments earn), and <code>hold_days</code>. In <code>summary</code>, a fixed amount shows as <code>rate_bps: 0</code> and first payment only as <code>months: 1</code>.</li>
<li><code>campaigns</code>: <code>generated_at</code>, <code>month_start</code>, and <code>campaigns[]</code>, one for each of your campaigns and product:
<code>campaign</code> (its name) and <code>code</code>, both <code>null</code> for your plain link, <code>archived</code>, <code>product</code>, <code>name</code>,
<code>clicks</code> (<code>lifetime</code>, <code>month</code>), and <code>totals[]</code>, each with <code>currency</code>, <code>lifetime</code> and
<code>month</code> (<code>referrals</code>, <code>paid_sales</code>, <code>earned</code>). <code>clicks</code> is <code>null</code> where clicks aren't counted.</li>
<li><code>commissions</code>: <code>data[]</code>, newest first, each with <code>id</code>, <code>product</code>, <code>plan</code>, <code>paid_at</code>,
<code>payable_at</code>, <code>amount_cents</code>, <code>currency</code>, <code>state</code> (<code>held</code>, <code>payable</code>, <code>paid</code>,
<code>reversed</code>), <code>reversed_reason</code>, <code>payout_id</code>, <code>updated_at</code>; plus <code>generated_at</code>, <code>next_since</code> and
<code>next_cursor</code>. Pass <code>?cursor=</code> for the next page, <code>?limit=</code> (1–500), and <code>?since=</code> for only rows changed since your
last pull: pass the <code>next_since</code> that pull's first page returned. It reaches a few minutes back, so rows can come again; match them on <code>id</code>.</li>
</ul>
<p>You can have several tokens, one for each script or dashboard, and revoke each on the Account page. Whatever holds a token can also give it up
itself: <code>DELETE /feed/v1/token</code> with that token revokes it.</p>
<p>The feed carries what the portal shows and nothing more: no customer details, ever.</p>`,
    { nav: [["/portal", "Partner sign-in"]], brand: `${company} Partners`, index: true, csp: widget && TURNSTILE_CSP },
  )
}
