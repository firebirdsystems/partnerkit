/**
 * The admin's Test page. The owner follows a made-up partner's link and buys, and the page shows
 * which steps worked. Most of it reads what test-referral.ts noted; the Stripe key and the
 * product's link are checked here.
 */

import { offeredProducts, productConfig, productName, secretName, type Product, type ProductConfig } from "../config"
import type { Env } from "../env"
import { isUniqueViolation } from "../d1"
import { BETWEEN_PERIODS_REASON } from "../commissions"
import { back, day, esc, money, percent, table } from "../html"
import { referralLink } from "../partner-data"
import { referralView } from "../referral-view"
import {
  MAX_UNCODED,
  SALE_EVENTS,
  TEST_DAYS,
  endTest,
  isOpen,
  latestTest,
  noteForTest,
  startTest,
  testSale,
  untested,
  type TestEvent,
  type TestRun,
  type TestSale,
  type TestStep,
  type Uncoded,
  type WorkedOut,
} from "../test-referral"

export const TEST_PATH = /^\/admin\/test\/([a-z][a-z0-9_]{0,31})$/

const TIMEOUT_MS = 8000

// ---- What we can check ourselves ----

/** One permission of the product's Stripe key, and what is wrong with it, or null. */
export interface KeyCheck {
  what: string
  problem: string | null
}

/** What the product's key must be able to read, and a request that proves it can. */
function keyNeeds(p: ProductConfig): [what: string, path: string][] {
  const subscription = p.sale === "subscription"
  const needs: [string, string][] = []
  if (subscription)
    needs.push(["Invoices", "invoices"], ["Invoices (their payments)", "invoice_payments"], ["Charges", "charges"])
  if (p.stripeAccount !== undefined && subscription) needs.push(["Subscriptions", "subscriptions"])
  if (!subscription && (p.stripeAccount !== undefined || p.promotionCodes))
    needs.push(["Checkout Sessions", "checkout/sessions"])
  if (p.promotionCodes) needs.push(["Promotion Codes", "promotion_codes"])
  return needs
}

async function checkKey(env: Env, product: Product, p: ProductConfig): Promise<KeyCheck[]> {
  const needs = keyNeeds(p)
  if (needs.length === 0) return []
  const name = secretName("STRIPE_KEY", product)
  const key = env[name]
  if (!key) return [{ what: name, problem: "It isn't set, and this product needs it." }]
  if (/^[rs]k_test_/.test(key) && env.ALLOW_TEST_EVENTS !== "1")
    return [{ what: name, problem: "It is a test-mode key, and this deployment acts on live sales only." }]
  return Promise.all(
    needs.map(async ([what, path]) => {
      try {
        const res = await fetch(`https://api.stripe.com/v1/${path}?limit=1`, {
          headers: { Authorization: `Bearer ${key}` },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        })
        await res.body?.cancel()
        if (res.ok) return { what, problem: null }
        if (res.status === 401) return { what, problem: "Stripe doesn't accept the key." }
        if (res.status === 403)
          return { what, problem: `The key can't read this. Give it ${what.split(" (")[0]} read.` }
        return { what, problem: `Stripe answered ${res.status}. Reload in a minute.` }
      } catch {
        return { what, problem: "Stripe couldn't be reached. Reload in a minute." }
      }
    }),
  )
}

/** What a visit to the test's link found. */
export interface LinkCheck {
  /** Whether a cookie holding the code came back. */
  kept: boolean
  /** Why that can't be told, if it can't. */
  problem: string | null
}

const MAX_REDIRECTS = 4

/** Opens the link as a visitor would, following redirects, and looks for a cookie with the code. */
async function checkLink(link: string, code: string): Promise<LinkCheck> {
  let url = link
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetch(url, {
        redirect: "manual",
        headers: { Accept: "text/html", "User-Agent": "partnerkit test referral" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      await res.body?.cancel()
      if (res.headers.getSetCookie().some((c) => c.split(";")[0].toLowerCase().includes(code)))
        return { kept: true, problem: null }
      const next = res.status >= 300 && res.status < 400 && res.headers.get("Location")
      if (!next) return { kept: false, problem: res.ok ? null : `The page answered ${res.status}.` }
      url = new URL(next, url).href
      if (!url.startsWith("https://"))
        return { kept: false, problem: "The link redirects to an address that isn't https." }
    }
    return { kept: false, problem: "The link redirects too many times." }
  } catch {
    return { kept: false, problem: "The page couldn't be opened from here." }
  }
}

const keysNote = (keys: KeyCheck[]) => ({ step: "keys" as const, detail: JSON.stringify(keys) })

/** Whether the last key check still covers what the product needs, with no fault. */
const keysGood = (p: ProductConfig, keys: KeyCheck[] | null) =>
  keys !== null &&
  keys.every((k) => k.problem === null) &&
  keyNeeds(p).every(([what]) => keys.some((k) => k.what === what))

async function check(env: Env, product: Product, p: ProductConfig, code: string): Promise<void> {
  // Saved separately, so a slow site doesn't lose the key's result.
  await Promise.all([
    checkKey(env, product, p).then((keys) => noteForTest(env, code, [keysNote(keys)])),
    checkLink(referralLink(p, code), code).then((link) =>
      noteForTest(env, code, [{ step: "link", detail: JSON.stringify(link) }]),
    ),
  ])
}

export async function testAction(env: Env, product: Product, action: string): Promise<Response> {
  const p = productConfig(product)
  if (!p) return new Response("Not found", { status: 404 })
  const here = `/admin/test/${product}`
  if (action === "start") {
    let code: string
    try {
      code = await startTest(env, product)
    } catch (err) {
      // Pressed twice at once: the other one started it.
      if (isUniqueViolation(err)) return back(here, "msg", "A test is open.")
      throw err
    }
    await check(env, product, p, code)
    return back(here, "msg", "Test started.")
  }
  if (action === "end") {
    await endTest(env, product)
    return back(here, "msg", "Test ended. If you bought a subscription in it, cancel it in Stripe.")
  }
  if (action === "check") {
    const latest = await latestTest(env, product)
    if (!latest || !isOpen(latest.run)) return back(here, "err", "No test is open. Start one first.")
    await check(env, product, p, latest.run.code)
    return back(here, "msg", "Checked the Stripe key and the link again.")
  }
  return back(here, "err", "Not a valid action.")
}

// ---- Reading a test ----

export type State = "ok" | "waiting" | "problem" | "unseen"

export interface Step {
  name: string
  state: State
  /** Plain text. */
  note: string
}

/** Said after a sale's id, of what it has where the test's code should be. */
const INSTEAD: Record<Uncoded, string> = {
  none: "",
  other: " (it has something else there)",
  ended: " (it has the code of an earlier test: open this test's link in a new private window)",
}

const parse = <T>(event: TestEvent | undefined): T | null => (event ? (JSON.parse(event.detail) as T) : null)

/** What a test has seen, as steps in the order a referral takes them. */
export function readSteps(env: Env, product: Product, p: ProductConfig, events: TestEvent[]): Step[] {
  // Newest first, as latestTest gives them.
  const all = (step: TestStep) => events.filter((e) => e.step === step)
  const newest = (step: TestStep) => all(step)[0]
  const secret = secretName("STRIPE_WEBHOOK_SECRET", product)
  const [saleEvent] = SALE_EVENTS[p.sale]

  const sale = testSale(events)

  const noted = parse<KeyCheck[]>(newest("keys"))
  const keys = noted ?? []
  const badKeys = keys.filter((k) => k.problem !== null)
  const settings: Step = !env[secret]
    ? { name: "Settings", state: "problem", note: `${secret} isn't set, so nothing from Stripe is accepted.` }
    : badKeys.length
      ? { name: "Settings", state: "problem", note: badKeys.map((k) => `${k.what}: ${k.problem}`).join(" ") }
      : !keysGood(p, noted)
        ? { name: "Settings", state: "unseen", note: "The signing secret is set. The Stripe key wasn't checked." }
        : {
            name: "Settings",
            state: "ok",
            note: keys.length
              ? `The signing secret is set, and the Stripe key can read ${keys.map((k) => k.what).join(", ")}.`
              : "The signing secret is set. This product needs no Stripe key.",
          }

  const asked: Step = newest("asked")
    ? { name: "Your site knows the code", state: "ok", note: "It asked this service who the code is." }
    : sale
      ? { name: "Your site knows the code", state: "ok", note: "It never asked here, but the sale carried the code." }
      : {
          name: "Your site knows the code",
          state: "waiting",
          note: "It hasn't asked about the code. Only a site with the PARTNERS binding asks, so for any other this stays as it is until a sale arrives.",
        }

  const link = parse<LinkCheck>(newest("link"))
  const kept: Step = link?.kept
    ? { name: "Your site keeps the code", state: "ok", note: "Opening the link set a cookie that holds it." }
    : sale
      ? { name: "Your site keeps the code", state: "ok", note: "The sale carried it." }
      : {
          name: "Your site keeps the code",
          state: "unseen",
          note: `${link?.problem ?? "When we opened the link, no cookie held the code."} That can be right: a site may set it in the browser, or ask the visitor first. The sale will show.`,
        }

  const heard = (ref: "sale" | "other") => all("event").find((e) => e.ref === ref)?.detail
  const reachesName = "Stripe reaches this service"
  // Go by the sale's event: a wrong signature may have come from a stranger or another endpoint.
  const reaches: Step = heard("sale")
    ? { name: reachesName, state: "ok", note: `It sent ${heard("sale")}.` }
    : newest("signature")
      ? {
          name: reachesName,
          state: "problem",
          note: `A request came whose signature doesn't match ${secret}. Copy the signing secret of this endpoint in Stripe again: each endpoint has its own, and so do live and test mode.`,
        }
      : newest("test_mode")
        ? {
            name: reachesName,
            state: "problem",
            note: "It sent a test-mode event, which this deployment doesn't act on. Buy in live mode here, or test on a staging deploy with ALLOW_TEST_EVENTS.",
          }
        : heard("other")
          ? {
              name: reachesName,
              state: "waiting",
              note: `It sent ${heard("other")}, but no ${saleEvent}. If you have bought already, add that event to the endpoint in Stripe.`,
            }
          : {
              name: reachesName,
              state: "waiting",
              note: `Nothing yet. If you have bought already, check that Stripe has an endpoint for /webhooks/${product}, that it sends ${saleEvent}, and that it is in the same mode as the purchase.`,
            }

  const carriesName = "The sale carries the code"
  const uncoded = all("uncoded")
  const ownId = p.sale === "one_time" && uncoded.some((e) => e.detail === "other")
  const elsewhere = newest("taken")
  const carries: Step = sale
    ? { name: carriesName, state: "ok", note: `It is on ${sale.id}.` }
    : elsewhere
      ? { name: carriesName, state: "ok", note: `It is on ${elsewhere.detail}, which went to another product.` }
      : uncoded.length
        ? {
            name: carriesName,
            state: "problem",
            note: `${uncoded.length}${uncoded.length === MAX_UNCODED ? " or more" : ""} ${uncoded.length === 1 ? "sale has" : "sales have"} arrived with no partner's code: ${uncoded.map((e) => e.ref + INSTEAD[e.detail as Uncoded]).join(", ")}. If one is yours, the checkout isn't passing the code on.${ownId ? ' If your site keeps an id of its own in client_reference_id, set codeIn to "metadata".' : ""} See "Your product's site" in the README.`,
          }
        : { name: carriesName, state: "waiting", note: "No new customer's sale has arrived." }

  return [settings, asked, kept, reaches, carries, ownStep(p, sale, elsewhere), commissionStep(sale)]
}

function ownStep(p: ProductConfig, sale: TestSale | null, elsewhere: TestEvent | undefined): Step {
  const name = "The sale is this product's"
  if (!sale)
    return elsewhere
      ? {
          name,
          state: "problem",
          note: `The endpoint of ${productName(elsewhere.ref.split(":")[0])} took the sale, and this product's hasn't. If that is what you bought, buy ${p.name} instead. If not, check that this product has an endpoint of its own in Stripe, and see "Two products on one Stripe account" in the README.`,
        }
      : { name, state: "waiting", note: "" }
  if (sale.seen.state === "refused")
    return {
      name,
      state: "problem",
      note: `The sale would not be recorded: ${sale.seen.reason}. If the checkout sent the wrong thing, correct it and buy again: a resent event still says what it did. If the config was wrong, correct that and resend the event from Stripe.`,
    }
  if (sale.takers.length)
    return {
      name,
      state: "problem",
      note: `The endpoint of ${sale.takers.map(productName).join(" and ")} takes this sale too. Give the products that share a Stripe account the same stripeAccount, then resend the event from Stripe to each endpoint, or start another test. See "Two products on one Stripe account" in the README.`,
    }
  // One that failed may have done so before it was known whose it is.
  if (sale.seen.state === "failed") return { name, state: "waiting", note: "" }
  return { name, state: "ok", note: `It counts for ${p.name}.` }
}

function commissionStep(sale: TestSale | null): Step {
  const name = "The commission is worked out"
  switch (sale?.seen.state) {
    case "failed":
      return {
        name,
        state: "problem",
        note: `The sale couldn't be handled: ${sale.seen.reason}. Stripe sends it again by itself, or you can resend it.`,
      }
    case "worked": {
      const { earned_cents, basis_cents, rate_bps, fixed_cents, currency } = sale.seen.worked
      return {
        name,
        state: "ok",
        note:
          fixed_cents == null
            ? `${money(earned_cents, currency)}: ${percent(rate_bps)} of ${money(basis_cents, currency)}, before tax.`
            : `${money(earned_cents, currency)}: the fixed amount for a payment in ${currency.toUpperCase()}, whatever was paid.`,
      }
    }
    case "free":
      return {
        name,
        state: "unseen",
        note: "Not tested: nothing was paid. A paid purchase, refunded afterwards, tests this as well.",
      }
    case "between":
      return {
        name,
        state: "unseen",
        note: `Not tested: ${BETWEEN_PERIODS_REASON}. A real one would earn nothing either.`,
      }
    case "promotion":
      return {
        name,
        state: "unseen",
        note: `Not tested: the promotion code ${sale.seen.promotionCode} is a partner's, and counts ahead of the link, so a real sale would credit that partner. Buy again without it.`,
      }
    default:
      return { name, state: "waiting", note: "" }
  }
}

/** The commission as the portal would show it to a partner. */
const asPartnerSees = (product: Product, w: WorkedOut) =>
  referralView({
    id: "",
    product,
    plan: w.plan,
    paid_at: w.paid_at,
    payable_at: w.payable_at,
    amount_cents: w.first.earned_cents,
    currency: w.currency,
    state: "held",
    reversed_reason: null,
    payout_id: null,
    updated_at: w.paid_at,
    ...w.first,
    rate_bps: w.rate_bps,
    fixed_cents: w.fixed_cents ?? null,
    invoice: w.payments > 1 ? { payments: w.payments, basis_cents: w.basis_cents, earned_cents: w.earned_cents } : null,
    window_months: w.window_months,
    window_payments: w.window_payments ?? null,
    campaign: null,
    payout_at: null,
    adjustments: [],
  })

// ---- Pages ----

const STATES: Record<State, string> = {
  ok: "Works",
  waiting: `<span class="muted">Waiting</span>`,
  problem: `<span class="state-reversed">Problem</span>`,
  unseen: `<span class="muted">Can't tell</span>`,
}

const button = (product: Product, action: string, label: string, secondary = true) =>
  `<form class="inline" method="post" action="/admin/test/${product}"><input type="hidden" name="action" value="${action}"><button${secondary ? ' class="secondary"' : ""}>${label}</button></form>`

/** What a test showed: a commission, only that the code arrives, or neither. */
function result(events: TestEvent[]): "passed" | "tracked" | null {
  const sale = testSale(events)
  if (!sale || sale.takers.length) return null
  return sale.seen.state === "worked" ? "passed" : sale.seen.state === "free" ? "tracked" : null
}

/** What a test came to, in a few words. */
function verdict(latest: { run: TestRun; events: TestEvent[] } | null): string {
  if (!latest) return "Not tested"
  const started = day(latest.run.started_at)
  const came = result(latest.events)
  if (came === "passed") return `Worked, ${started}`
  if (came === "tracked") return `Tracking worked, commission not tested, ${started}`
  return isOpen(latest.run) ? "Test open" : `Didn't finish, ${started}`
}

export async function testsPage(env: Env): Promise<string> {
  const rows = await Promise.all(
    offeredProducts().map(async ([id, p]) => {
      const latest = await latestTest(env, id)
      return [`<a href="/admin/test/${id}">${esc(p.name)}</a>`, esc(verdict(latest))]
    }),
  )
  return `<h1>Test referrals</h1>
<p>Follow a made-up partner's link to your own product and buy. This shows which steps worked, from the link to the commission.
Nothing is added to any partner's balance.</p>
${table(["Product", "Last test"], rows)}`
}

const HOW_TO_BUY: Record<ProductConfig["sale"], string> = {
  subscription:
    "To test tracking without paying, use a free trial that Stripe runs, or a promotion code for 100% off. To test the commission too, pay, then refund the payment. Either way, cancel the subscription in Stripe afterwards.",
  one_time:
    "To test tracking without paying, use a promotion code for 100% off. To test the commission too, pay, then refund the payment in Stripe.",
}

const howToBuy = (p: ProductConfig) =>
  HOW_TO_BUY[p.sale] + (p.promotionCodes ? " Don't use a partner's promotion code: it counts ahead of the link." : "")

/** Null for a product the config doesn't have. */
export async function testPage(env: Env, product: Product): Promise<string | null> {
  const p = productConfig(product)
  if (!p) return null
  const title = `<h1>Test a referral to ${esc(p.name)}</h1>`
  let latest = await latestTest(env, product)
  if (!latest)
    return `${title}
<p>This gives you the link of a made-up partner. Open it, buy as a customer would, and come back here to see which steps worked.</p>
<p class="muted">${howToBuy(p)}</p>
${button(product, "start", "Start a test", false)}`

  // Looked at again after a fault, so one that has been put right doesn't stay on the page.
  if (isOpen(latest.run) && !keysGood(p, parse<KeyCheck[]>(latest.events.find((e) => e.step === "keys")))) {
    await noteForTest(env, latest.run.code, [keysNote(await checkKey(env, product, p))])
    // The test too, not only what it saw: it may have ended meanwhile, or another been started.
    latest = (await latestTest(env, product)) ?? latest
  }
  const { run, events } = latest
  const open = isOpen(run)
  const steps = readSteps(env, product, p, events)
  const seen = testSale(events)?.seen
  const came = result(events)
  const problems = steps.filter((s) => s.state === "problem").length
  const summary = problems
    ? `<p class="msg err">${problems === 1 ? "1 step needs" : `${problems} steps need`} fixing.</p>`
    : came === "passed"
      ? `<p class="msg">It works: a sale through a partner's link earns them a commission.</p>`
      : came === "tracked"
        ? `<p class="msg">Tracking works: the code arrived with the sale. The commission wasn't tested, because nothing was paid.</p>`
        : seen?.state === "promotion"
          ? `<p class="msg">This doesn't show whether the link earns a commission: a partner's promotion code was used, and counts ahead of it.</p>`
          : ""
  const link = referralLink(p, run.code)
  return `${title}
${summary}
${
  open
    ? `<p>1. Open this link in a private window: <a href="${esc(link)}" rel="noreferrer" target="_blank">${esc(link)}</a><br>
2. Buy ${esc(p.name)} as a new customer would.<br>
3. <a href="/admin/test/${product}">Reload this page.</a></p>
<p class="muted">${howToBuy(p)}</p>`
    : `<p>This test, started ${esc(day(run.started_at))}, has ended.</p>`
}
${table(
  ["Step", "", "What we saw"],
  steps.map((s) => [esc(s.name), STATES[s.state], `<span style="white-space:normal">${esc(s.note)}</span>`]),
)}
<p>${open ? `${button(product, "check", "Check the key and link again")} ${button(product, "end", "End the test")}` : button(product, "start", "Start another test", false)}</p>
${
  seen?.state === "worked"
    ? `<h2>What the partner would see</h2>
<div class="card">${asPartnerSees(product, seen.worked)}</div>`
    : ""
}
<p class="muted">${open ? `The test ends by itself on ${esc(day(run.expires_at))}, after ${TEST_DAYS} days. ` : ""}A test works its commission out as a real sale does, but stores none: it can't show that the ledger takes one. Any new customer's sale without a code is listed above, so it may not be yours.</p>`
}

/** For the admin's first page: the products nobody has tested and nobody has sold. */
export async function untestedNotice(env: Env): Promise<string> {
  const products = await untested(
    env,
    offeredProducts().map(([id]) => id),
  )
  if (!products.length) return ""
  const links = products.map((id) => `<a href="/admin/test/${id}">${esc(productName(id))}</a>`)
  return `<p class="msg">No referral has been recorded or tested yet for ${links.join(", ")}. A test shows whether a partner's sale would reach you.</p>`
}
