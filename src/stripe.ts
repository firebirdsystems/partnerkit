/**
 * Stripe webhooks, one endpoint per product.
 *
 *   POST /webhooks/<product id>
 *     subscription product   invoice.paid
 *     one_time product       checkout.session.completed, checkout.session.async_payment_succeeded
 *     both                   charge.refunded, refund.updated, refund.failed, charge.refund.updated,
 *                            charge.dispute.*
 *
 * The signature is checked against the secret of the product in the path, so
 * an event can't be credited to another product. Products that share a Stripe
 * account each receive every sale; saleVerdict decides whose it is.
 *
 * A product with promotionCodes also credits a sale by the promotion code the
 * customer paid with: see promotionPartner.
 *
 * What arrives while the owner is testing a referral is noted for the admin's
 * Test page, and a sale with the test's code goes to rehearse, not the ledger.
 */

import {
  chargeAmountKnown,
  disputeTakes,
  isActivePartnerCode,
  isPartnerCode,
  dropPromotionCredit,
  clearUnrecorded,
  keepPromotionCredit,
  noteUnrecorded,
  promotionCredit,
  recordRefundFailure,
  recordSale,
  samePartner,
  unclearRefundTotals,
  updateCharge,
  worthOf,
  type ChargeUpdate,
  type Credit,
  type Payment,
  type Sale,
} from "./commissions"
import { isProduct, productConfig, secretName, type Product, type ProductConfig } from "./config"
import { normalizeCode } from "./codes"
import type { Env } from "./env"
import { json, readCapped } from "./http"
import { now } from "./time"
import { webhookHeard } from "./program-info"
import {
  badSignature,
  eventHeard,
  isOpen,
  keepTestPromotion,
  saleElsewhere,
  saleSeen,
  SALE_EVENTS,
  testPromotion,
  testRun,
  uncodedSale,
  type PromotionCredit,
  type TestRun,
  type Uncoded,
  type WorkedOut,
} from "./test-referral"

interface StripeEvent {
  id: string
  type: string
  /** Unix seconds. */
  created: number
  livemode: boolean
  data: { object: Record<string, unknown> }
}

const SIGNATURE_TOLERANCE_SECONDS = 300
const STRIPE_SIGNATURE = /^t=\d+,(?:v\d=[0-9a-f]{64},?)+$/
const MAX_WEBHOOK_BYTES = 512 * 1024
const STRIPE_TIMEOUT_MS = 10_000

const hmacKey = (secret: string, use: "sign" | "verify") =>
  crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [use])

const signedContent = (payload: string, timestamp: number) => new TextEncoder().encode(`${timestamp}.${payload}`)

function fromHex(hex: string): Uint8Array<ArrayBuffer> | null {
  if (!/^(?:[0-9a-f]{2})+$/.test(hex)) return null
  return Uint8Array.from(hex.match(/../g)!, (byte) => parseInt(byte, 16))
}

export async function signPayload(payload: string, secret: string, timestamp: number): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), signedContent(payload, timestamp))
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("")
}

/** Checks a Stripe-Signature header (t=<unix>,v1=<hex>[,v1=<hex>]) against the raw body. */
export async function verifyStripeSignature(
  payload: string,
  header: string | null,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!header) return false
  let timestamp = NaN
  const signatures: string[] = []
  for (const part of header.split(",")) {
    const [k, v] = part.split("=", 2)
    if (k === "t") timestamp = Number(v)
    else if (k === "v1" && v) signatures.push(v)
  }
  if (!Number.isFinite(timestamp) || signatures.length === 0) return false
  if (Math.abs(nowSeconds - timestamp) > SIGNATURE_TOLERANCE_SECONDS) return false
  const key = await hmacKey(secret, "verify")
  const content = signedContent(payload, timestamp)
  for (const signature of signatures) {
    const mac = fromHex(signature)
    if (mac && (await crypto.subtle.verify("HMAC", key, mac, content))) return true
  }
  return false
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null)
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null)
const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null
/** Stripe sends a related object as either its id or the expanded object. */
const idOf = (v: unknown): string | null => str(v) ?? str(obj(v)?.id)
const unixToIso = (seconds: number) => new Date(seconds * 1000).toISOString()
const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

export async function handleWebhook(req: Request, env: Env, product: Product): Promise<Response> {
  const secret = env[secretName("STRIPE_WEBHOOK_SECRET", product)]
  // A product removed from the config keeps its endpoint while its secret is
  // set, so refunds and disputes on its past sales still arrive. New sales for
  // it are ignored.
  if (!secret && !isProduct(product)) return json({ error: "Not found." }, 404)
  if (!env.DB || !secret) return json({ error: "Not configured." }, 503)

  const payload = await readCapped(req, MAX_WEBHOOK_BYTES)
  if (payload === null) {
    console.error(`[stripe:${product}] rejected a webhook body over the size limit`)
    return json({ error: "Payload too large." }, 413)
  }
  if (!(await verifyStripeSignature(payload, req.headers.get("Stripe-Signature"), secret))) {
    // Without one of Stripe's shape it isn't Stripe, so it says nothing about the secret and costs no query.
    if (STRIPE_SIGNATURE.test(req.headers.get("Stripe-Signature") ?? "")) await badSignature(env, product)
    return json({ error: "Invalid signature." }, 400)
  }

  let event: StripeEvent
  try {
    event = JSON.parse(payload) as StripeEvent
  } catch {
    return json({ error: "Invalid JSON." }, 400)
  }
  // For the public status: the endpoint and its secret work, whatever the event.
  await webhookHeard(env, product)
  // Acknowledge a test-mode event in production so Stripe stops retrying, but don't act on it.
  const acted = event.livemode || env.ALLOW_TEST_EVENTS === "1"
  await eventHeard(env, product, productConfig(product)?.sale, event.type, acted)
  if (!acted) return json({ received: true, ignored: "test mode" })

  const seen = await env.DB.prepare("SELECT 1 FROM events WHERE account = ? AND id = ?").bind(product, event.id).first()
  if (seen) return json({ received: true, duplicate: true })

  let outcome: string
  try {
    outcome = await dispatch(env, product, event)
  } catch (err) {
    // Stripe redelivers on a 5xx, with backoff, for up to three days.
    console.error(`[stripe:${product}] ${event.type} ${event.id} failed:`, (err as Error).message)
    await noteUncoded(env, product, event, null)
    return json({ error: "Not handled; will retry." }, 500)
  }
  await noteUncoded(env, product, event, outcome)

  // Ignored events aren't stored. If one was ignored because of a config
  // mistake (a subscription product set as one_time), resending it from Stripe
  // after the fix must reach the handler.
  // The same goes for a sale that recorded nothing: once its code is added, its
  // partner enabled or the terms changed, a resend must be able to record it.
  if (NOT_STORED.has(outcome)) return json({ received: true, outcome })

  // Every handler is idempotent, so a redelivery racing this insert is harmless.
  await env.DB.prepare("INSERT INTO events (account, id, type, handled_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING")
    .bind(product, event.id, event.type, now())
    .run()
  return json({ received: true, outcome })
}

/** The sale belongs to another product on the same Stripe account, whose endpoint records it. */
const OTHER_PRODUCT = "other product"

/** A dispute was recorded, but how much of the charge it is for had to be guessed. */
const AMOUNT_UNKNOWN = "charge amount unknown"

/** The sale carried a test referral's code. */
const TEST_REFERRAL = "test referral"

/** Outcomes a resent event can improve on, so the event isn't marked as handled. All but AMOUNT_UNKNOWN wrote nothing. */
const NOT_STORED = new Set([
  "ignored",
  OTHER_PRODUCT,
  AMOUNT_UNKNOWN,
  TEST_REFERRAL,
  "no code",
  "unknown_code",
  "inactive_partner",
  "outside_window",
  "no_program",
])

const referralProduct = (metadata: unknown) => str(obj(metadata)?.referral_product)?.trim().toLowerCase() || null

/** `problem` is null when another endpoint records the sale; otherwise it is logged. */
type Verdict = { take: true } | { take: false; problem: string | null }

/**
 * Decides whether a sale belongs to this product. `named` is the product id
 * from the sale's metadata.referral_product, or null.
 *
 * A product with a stripeAccount takes only sales that name it. A product
 * without one takes every sale its endpoint receives, except one naming a
 * same-kind product that has a stripeAccount: that config is half set up, and
 * taking the sale would credit it to whichever endpoint received it first.
 */
function saleVerdict(env: Env, product: Product, named: string | null): Verdict {
  const config = productConfig(product)
  if (!config) return { take: false, problem: null }
  if (named === product) return { take: true }
  const other = named === null ? undefined : productConfig(named)
  const sameKind = other?.sale === config.sale
  if (config.stripeAccount === undefined) {
    return sameKind && other.stripeAccount !== undefined
      ? {
          take: false,
          problem: `is for product ${JSON.stringify(named)}, which has stripeAccount ${JSON.stringify(other.stripeAccount)}, but this product has no stripeAccount`,
        }
      : { take: true }
  }
  if (sameKind && other.stripeAccount === config.stripeAccount) {
    // Silent only if that product's endpoint is set up to record it.
    const theirSecret = secretName("STRIPE_WEBHOOK_SECRET", named!)
    return {
      take: false,
      problem: env[theirSecret]
        ? null
        : `is for product ${JSON.stringify(named)}, whose endpoint has no ${theirSecret}`,
    }
  }
  return {
    take: false,
    problem:
      named === null
        ? "has no metadata.referral_product"
        : `is for product ${JSON.stringify(named.slice(0, 40))}, which is not a ${config.sale} product on Stripe account ${JSON.stringify(config.stripeAccount)}`,
  }
}

/**
 * Whether a sale is this product's. Logs a sale that no product would record.
 *
 * An event, even a resent one, carries the metadata from when it was created.
 * So before giving up on a sale, the metadata is re-read from Stripe (`path`
 * is the subscription or session) in case it was set or fixed since. A product
 * without a stripeAccount does this only if it has a key. `noteAs` is the id the
 * sale would be recorded under, for the admin's list of sales not recorded, or
 * null for a sale no link's code named: one that only carries a discount may be
 * nobody's, and what its promotion code is isn't read for another product's sale.
 */
async function isOurSale(
  env: Env,
  product: Product,
  metadata: unknown,
  what: string,
  path: string | null,
  noteAs: string | null,
): Promise<boolean> {
  const verdict = await currentVerdict(env, product, metadata, path)
  if (verdict.take) return true
  if (verdict.problem !== null) {
    console.warn(`[stripe:${product}] ${what} was not recorded: it ${verdict.problem}`)
    await noteUnrecorded(env, product, noteAs, `it ${verdict.problem}`)
  }
  return false
}

/** saleVerdict on the event's metadata, then on what Stripe has now if the event's wouldn't do. */
async function currentVerdict(env: Env, product: Product, metadata: unknown, path: string | null): Promise<Verdict> {
  const verdict = saleVerdict(env, product, referralProduct(metadata))
  if (verdict.take || verdict.problem === null || !path) return verdict
  if (productConfig(product)?.stripeAccount === undefined && !env[secretName("STRIPE_KEY", product)]) return verdict
  return saleVerdict(env, product, referralProduct(await currentMetadata(env, product, path)))
}

/**
 * A sale with a test referral's code: does what a partner's sale would go through and notes what came
 * of it, with nothing written to the ledger. `sale` is null when nothing was paid, as for a free trial,
 * which still shows that the code arrived. `promotion` finds the partner's promotion code that a real sale
 * would be credited by instead of the link. Throws where a real sale would, so Stripe sends it again.
 */
async function rehearse(
  env: Env,
  product: Product,
  run: TestRun,
  id: string,
  at: number,
  metadata: unknown,
  path: string | null,
  sale: (() => Sale) | null,
  promotion: () => Promise<PromotionCredit | null>,
): Promise<string> {
  // A subscription bought in a test goes on renewing until it is cancelled.
  if (!isOpen(run)) return TEST_REFERRAL
  if (run.product !== product) {
    await saleElsewhere(env, run, id, product, (await currentVerdict(env, product, metadata, path)).take)
    return TEST_REFERRAL
  }
  try {
    const verdict = await currentVerdict(env, product, metadata, path)
    if (!verdict.take) {
      const reason = verdict.problem ?? `is for product ${JSON.stringify(referralProduct(metadata))}`
      await saleSeen(env, run, id, at, { state: "refused", reason: `it ${reason}` })
      return TEST_REFERRAL
    }
    const credited = await promotion()
    if (credited) {
      await saleSeen(env, run, id, at, { state: "promotion", promotionCode: credited.promotionCode })
    } else if (!sale) {
      await saleSeen(env, run, id, at, { state: "free" })
    } else {
      const worked = await workOut(sale(), productConfig(product)!.terms)
      await saleSeen(env, run, id, at, { state: "worked", worked })
    }
  } catch (err) {
    await saleSeen(env, run, id, at, { state: "failed", reason: (err as Error).message })
    throw err
  }
  return TEST_REFERRAL
}

async function workOut(sale: Sale, terms: ProductConfig["terms"]): Promise<WorkedOut> {
  const { rateBps, payableAt, parts } = await worthOf(sale, terms, null)
  return {
    plan: sale.plan,
    paid_at: sale.paidAt,
    payable_at: payableAt,
    currency: sale.currency,
    rate_bps: rateBps,
    window_months: terms.months,
    basis_cents: sale.basisCents,
    earned_cents: parts.reduce((sum, p) => sum + p.earnedCents, 0),
    payments: parts.length,
    first: { basis_cents: parts[0].basisCents, earned_cents: parts[0].earnedCents },
  }
}

/** Outcomes that can leave a new sale without a partner: null is one that failed. OTHER_PRODUCT may be one that names none. */
const UNCREDITED = new Set([null, "ignored", OTHER_PRODUCT, TEST_REFERRAL, "no code", "unknown_code"])

/**
 * Notes a new customer's sale that credited nobody and carries no partner's code, which is what the
 * Test page shows when the checkout isn't passing the code on. A sale for nothing counts; a renewal,
 * and a sale that names another product, don't. Nothing here may change what Stripe is answered.
 */
async function noteUncoded(env: Env, product: Product, event: StripeEvent, outcome: string | null): Promise<void> {
  const sale = newSale(product, event)
  if (!sale) return
  try {
    await uncodedSale(env, product, sale.id, await codeInstead(env, product, sale, outcome))
  } catch (err) {
    console.error("[test referral] not noted:", (err as Error).message)
  }
}

/** What a new sale has where the test's code should be, or null if it is none of the test's business. */
async function codeInstead(
  env: Env,
  product: Product,
  { code, metadata, subscription }: NonNullable<ReturnType<typeof newSale>>,
  outcome: string | null,
): Promise<Uncoded | null> {
  if (!UNCREDITED.has(outcome)) return null
  const named = referralProduct(metadata)
  if (named !== null && !saleVerdict(env, product, named).take) return null
  // A first invoice for nothing records no sale, but keeps the partner its promotion code named.
  if (subscription !== null && (await promotionCredit(env, product, subscription)) !== null) return null
  if (code === null) return "none"
  const test = await testRun(env, code)
  if (test) return isOpen(test) ? null : "ended"
  return (await isPartnerCode(env, code)) ? null : "other"
}

/** A new customer's sale in an event, whatever was paid, or null if there is none. */
function newSale(product: Product, event: StripeEvent) {
  const object = event.data.object
  const id = str(object.id)
  const sale = productConfig(product)?.sale
  if (!id || !sale || !SALE_EVENTS[sale].includes(event.type)) return null
  if (sale === "subscription") {
    if (object.billing_reason !== "subscription_create") return null
    const details = subscriptionDetails(object)
    return {
      id,
      code: invoiceCode(object),
      metadata: details?.metadata,
      subscription: idOf(details?.subscription) ?? idOf(object.subscription),
    }
  }
  // One paid by bank transfer, say, comes again once it is.
  if (!isPurchase(object) || object.payment_status === "unpaid") return null
  return { id, code: sessionCode(product, object).linked, metadata: object.metadata, subscription: null }
}

/** Where a subscription's metadata is on its invoice: see subscriptionInvoice. */
const subscriptionDetails = (invoice: Record<string, unknown>) =>
  obj(obj(invoice.parent)?.subscription_details) ?? obj(invoice.subscription_details)

const invoiceCode = (invoice: Record<string, unknown>) =>
  normalizeCode(obj(subscriptionDetails(invoice)?.metadata)?.referral_code)

/** The code on a Checkout Session; `stamped` only if it is in the metadata. */
function sessionCode(product: Product, session: Record<string, unknown>) {
  const stamped = normalizeCode(obj(session.metadata)?.referral_code)
  const linked =
    stamped ?? (productConfig(product)?.codeIn === "metadata" ? null : normalizeCode(session.client_reference_id))
  return { stamped, linked }
}

/** Not a session that starts a subscription or only saves a card. */
const isPurchase = (session: Record<string, unknown>) => session.mode !== "subscription" && session.mode !== "setup"

/** Reads the current metadata of a subscription or Checkout Session from Stripe. */
async function currentMetadata(env: Env, product: Product, path: string): Promise<unknown> {
  const keyName = secretName("STRIPE_KEY", product)
  const key = env[keyName]
  if (!key) throw new Error(`${keyName} is not set, so ${path} can't be read to find the sale's product`)
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`Stripe returned ${res.status} for ${path}`)
  return ((await res.json()) as { metadata?: unknown }).metadata
}

/** Reads an object from Stripe with the product's key. Throws if it can't, so the event is redelivered. */
async function stripeRead(env: Env, product: Product, path: string, why: string): Promise<Record<string, unknown>> {
  const keyName = secretName("STRIPE_KEY", product)
  const key = env[keyName]
  if (!key) throw new Error(`${keyName} is not set, so ${why}`)
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
  })
  if (!res.ok)
    throw new Error(`Stripe returned ${res.status} for ${path}, so ${why}. ${keyName} needs ${PROMOTION_ACCESS}.`)
  return (await res.json()) as Record<string, unknown>
}

const PROMOTION_ACCESS =
  "Promotion Codes read, with Invoices read for a subscription product or Checkout Sessions read for a one_time one"
/** More promotion codes than this on one sale aren't looked at. */
const MAX_PROMOTIONS = 10

/** The promotion codes among discounts, each an id or the object in full. A discount that is only an id has none to show. */
const promotionsOf = (discounts: unknown): unknown[] =>
  (Array.isArray(discounts) ? discounts : []).map((d) => obj(d)?.promotion_code).filter((p) => str(p) || obj(p))

/**
 * The partner whose promotion code a sale was paid with, or null if none of `promotions` is a
 * partner's. Each is a promotion code's id, read from Stripe here, or the object in full.
 *
 * A promotion code is a partner's when its metadata.referral_code is an active partner's code, or else
 * when its own text is their current code. One that is neither is the company's own promotion, or a
 * partner's who has been disabled, and credits nobody, so a link's code still counts on that sale.
 *
 * `kept` is the code a subscription was credited by when it started, for its first invoice read again.
 */
async function promotionPartner(
  env: Env,
  product: Product,
  promotions: unknown[],
  kept: string | null = null,
): Promise<(Credit & { promotionCode: string }) | null> {
  for (const named of promotions.slice(0, MAX_PROMOTIONS)) {
    const promotion =
      obj(named) ??
      (await stripeRead(
        env,
        product,
        `promotion_codes/${encodeURIComponent(named as string)}`,
        "the sale's promotion code can't be read to see whether it is a partner's",
      ))
    const typed = str(promotion.code)
    if (!typed) continue
    // The metadata is the company naming a partner, by any code of theirs. The text only happens to
    // spell one, so it has to be the code the partner uses now. Either way the partner has to be active.
    //
    // A subscription's first invoice read again makes two exceptions, so that a partner who changes
    // code, or is disabled for a while, keeps the subscriptions they brought. Metadata that names any
    // code of the partner the subscription was credited to counts. Text counts only if it is the very
    // code the subscription was credited by: another retired code of theirs that it spells is still a
    // coincidence.
    const stated = normalizeCode(obj(promotion.metadata)?.referral_code)
    const spelled = normalizeCode(typed)
    const code =
      stated && ((kept !== null && (await samePartner(env, stated, kept))) || (await isActivePartnerCode(env, stated)))
        ? stated
        : spelled && (spelled === kept || (await isActivePartnerCode(env, spelled, true)))
          ? spelled
          : null
    if (code) return { code, promotionCode: typed.slice(0, 200) }
  }
  return null
}

/**
 * An invoice's promotion codes. Its event gives each discount as an id (since API version 2020-08-27;
 * one `discount` object before), and a discount can't be fetched by id, so the invoice is read with
 * them expanded. An invoice with no discount costs no call.
 */
async function invoicePromotions(env: Env, product: Product, invoice: Record<string, unknown>, id: string) {
  const discounts = invoiceDiscounts(invoice)
  if (!discounts.some((d) => typeof d === "string")) return promotionsOf(discounts)
  const path = `invoices/${encodeURIComponent(id)}?expand[]=discounts.promotion_code`
  return promotionsOf((await stripeRead(env, product, path, `invoice ${id}'s promotion code can't be read`)).discounts)
}

const invoiceDiscounts = (invoice: Record<string, unknown>): unknown[] =>
  Array.isArray(invoice.discounts) ? invoice.discounts : invoice.discount ? [invoice.discount] : []

/** Whether a Checkout Session's event shows a discount that may be a promotion code's: one listed, or an amount taken off that the event doesn't account for. */
const sessionDiscounted = (session: Record<string, unknown>) =>
  Array.isArray(session.discounts) && session.discounts.length > 0
    ? promotionsOf(session.discounts).length > 0
    : (num(obj(session.total_details)?.amount_discount) ?? 0) > 0

/**
 * A Checkout Session's promotion codes. Its event lists its discounts since API version 2025-01-27,
 * and what it lists is taken as it stands. When it lists none and shows an amount taken off, the
 * session is read from Stripe with the breakdown of its total, which every version has.
 */
async function sessionPromotions(env: Env, product: Product, session: Record<string, unknown>) {
  const id = str(session.id)
  if ((Array.isArray(session.discounts) && session.discounts.length > 0) || !id) return promotionsOf(session.discounts)
  const path = `checkout/sessions/${encodeURIComponent(id)}?expand[]=total_details.breakdown`
  const read = await stripeRead(env, product, path, `checkout session ${id}'s promotion code can't be read`)
  const breakdown = obj(obj(read.total_details)?.breakdown)?.discounts
  return promotionsOf((Array.isArray(breakdown) ? breakdown : []).map((d) => obj(d)?.discount))
}

/**
 * Replaces the ledger's guesses at refund totals and disputed shares (see unclearRefundTotals)
 * with what Stripe says. A webhook passes its charge and product, and an error
 * Stripe may recover from is thrown so the event is redelivered. The daily run
 * passes neither and takes the next batch of charges still unclear, which is
 * how a key added or fixed later takes effect.
 */
export async function settleRefundTotals(env: Env, only?: { charge: string; product: Product }): Promise<void> {
  for (const unclear of await unclearRefundTotals(env, only?.charge ?? null)) {
    try {
      await settleRefundTotal(env, only?.product ?? unclear.product, unclear.charge, unclear.at)
    } catch (err) {
      if (only) throw err
      console.error(`[stripe:${unclear.product}] reading charge ${unclear.charge} failed:`, (err as Error).message)
    }
  }
}

async function settleRefundTotal(env: Env, product: Product, chargeId: string, tiedAt: number | null): Promise<void> {
  const keyName = secretName("STRIPE_KEY", product)
  const key = env[keyName]
  const guess =
    tiedAt === null
      ? `the share of ${chargeId} that is disputed is a guess: the charge's amount isn't known`
      : `the refund total of ${chargeId} is a guess: a refund and a failed refund share a second`
  if (!key) {
    return console.warn(`[stripe:${product}] ${guess}. Set ${keyName} (Charges read) to have it read from Stripe.`)
  }
  // Stripe's answer is dated when it was asked for, so a report that arrives
  // meanwhile is newer and wins. To count as newer than the shared second
  // itself, the question has to be asked after that second is over.
  const msLeft = tiedAt === null ? 0 : (tiedAt + 1) * 1000 - Date.now()
  if (msLeft > 0) await new Promise((done) => setTimeout(done, msLeft))
  const read = await readCharge(key, chargeId)
  // Asking again would get the same answer. The daily run asks again anyway, in case the key is fixed.
  if ("refused" in read) {
    return console.error(
      `[stripe:${product}] ${guess}, and ${keyName} can't read the charge (Stripe returned ${read.refused})`,
    )
  }
  await updateCharge(env, { id: chargeId, ...read })
}

/**
 * Reads a charge's amount and refund total from Stripe, dated when they were asked for. `refused` is the
 * status when the key can't read it. Throws on an error that a retry may get past.
 */
async function readCharge(
  key: string,
  chargeId: string,
): Promise<{ refused: number } | Required<Pick<ChargeUpdate, "paymentIntent" | "refunded">>> {
  const askedAt = Math.floor(Date.now() / 1000)
  const res = await fetch(`https://api.stripe.com/v1/charges/${encodeURIComponent(chargeId)}`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
  })
  if (res.status === 429 || res.status >= 500) throw new Error(`Stripe returned ${res.status} for charge ${chargeId}`)
  if (!res.ok) return { refused: res.status }
  const charge = (await res.json()) as { amount?: unknown; amount_refunded?: unknown; payment_intent?: unknown }
  const amount = num(charge.amount)
  const refunded = num(charge.amount_refunded)
  if (amount === null || refunded === null) throw new Error(`Stripe returned no refund total for charge ${chargeId}`)
  return { paymentIntent: idOf(charge.payment_intent), refunded: { of: amount, amount: refunded, at: askedAt } }
}

/**
 * Records a dispute. Its event gives the disputed amount but not the charge's, and a subscription payment can
 * pay several invoices, so what this one was paid doesn't tell either: the charge is read from Stripe. If the
 * key can't read it, the ledger goes by the sales it has on that payment, and the daily run asks again (see
 * settleRefundTotals). A one-time sale's payment is all its own.
 *
 * Returns the outcome. One that rests on that guess isn't stored, so resending the event asks again too.
 */
async function recordDispute(
  env: Env,
  product: Product,
  update: ChargeUpdate & { dispute: NonNullable<ChargeUpdate["dispute"]> },
): Promise<string> {
  const keyName = secretName("STRIPE_KEY", product)
  const key = env[keyName]
  let refunded: ChargeUpdate["refunded"]
  let failure: unknown
  let problem: string | undefined
  if (
    productConfig(product)?.sale !== "one_time" &&
    disputeTakes(update.dispute.status) &&
    !(await chargeAmountKnown(env, update.id))
  ) {
    try {
      const read = key ? await readCharge(key, update.id) : null
      if (!read) problem = `Set ${keyName}, with Charges read`
      else if ("refused" in read)
        problem = `${keyName} can't read it (Stripe returned ${read.refused}): give it Charges read`
      else refunded = read.refunded
    } catch (err) {
      failure = err
    }
  }
  await updateCharge(env, { ...update, refunded })
  // The dispute is on record, so nothing disputed is paid out meanwhile. The redelivery asks again.
  if (failure) throw failure
  if (!problem) return "charge updated"
  console.warn(
    `[stripe:${product}] the amount of disputed charge ${update.id} isn't known, so its commission may be too low until it is. ${problem}.`,
  )
  return AMOUNT_UNKNOWN
}

async function dispatch(env: Env, product: Product, event: StripeEvent): Promise<string> {
  const object = event.data.object
  const sale = productConfig(product)?.sale
  switch (event.type) {
    case "invoice.paid":
      return sale === "subscription" ? subscriptionInvoice(env, product, object, event) : "ignored"
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      // A subscription's sale is recorded from its invoice; the session would count it twice.
      return sale === "one_time" ? checkoutSession(env, product, object, event) : "ignored"
    case "charge.refunded": {
      const id = str(object.id)
      const amount = num(object.amount)
      const refunded = num(object.amount_refunded)
      if (!id || amount === null || refunded === null) return "ignored"
      await updateCharge(env, {
        id,
        paymentIntent: idOf(object.payment_intent),
        refunded: { of: amount, amount: refunded, at: event.created },
      })
      await settleRefundTotals(env, { charge: id, product })
      return "charge updated"
    }
    // Stripe sends charge.refund.updated (deprecated) only for some refunds, and
    // refund.* for all. One failure can arrive as several of them, which is harmless.
    case "refund.updated":
    case "refund.failed":
    case "charge.refund.updated": {
      // Only a refund that didn't go through matters: the money stayed with us.
      const status = str(object.status)
      if (status !== "failed" && status !== "canceled") return "ignored"
      const id = str(object.id)
      const charge = idOf(object.charge)
      const amount = num(object.amount)
      const created = num(object.created)
      if (!id || !charge || amount === null || created === null) return "ignored"
      await recordRefundFailure(env, { id, chargeId: charge, amount, created, failedAt: event.created })
      await settleRefundTotals(env, { charge, product })
      return "charge updated"
    }
    case "charge.dispute.created":
    case "charge.dispute.updated":
    case "charge.dispute.closed": {
      const id = str(object.id)
      const charge = idOf(object.charge)
      const status = str(object.status)
      const amount = num(object.amount)
      if (!id || !charge || !status || amount === null) return "ignored"
      return recordDispute(env, product, {
        id: charge,
        paymentIntent: idOf(object.payment_intent),
        dispute: { id, amount, status, at: event.created },
      })
    }
    default:
      return "ignored"
  }
}

/**
 * A subscription payment. The product's checkout puts the partner's code in
 * the subscription's metadata (referral_code), and Stripe copies it onto every
 * invoice: under parent.subscription_details since API version 2025-03-31,
 * under subscription_details before.
 *
 * With promotionCodes, a partner's promotion code on the subscription's first
 * invoice counts ahead of that, for that invoice and every later one of the
 * subscription: otherwise a customer who followed one partner's link and then
 * typed another's code would go back to the first from the second invoice on.
 */
async function subscriptionInvoice(
  env: Env,
  product: Product,
  invoice: Record<string, unknown>,
  event: StripeEvent,
): Promise<string> {
  const id = str(invoice.id)
  const paid = num(invoice.amount_paid)
  if (!id || paid === null) return "ignored"
  // This delivery decides afresh whether the sale is listed as not recorded.
  await clearUnrecorded(env, id, product)

  const details = subscriptionDetails(invoice)
  const subscription = idOf(details?.subscription) ?? idOf(invoice.subscription)
  const subscriptionPath = subscription && `subscriptions/${encodeURIComponent(subscription)}`
  const linked = invoiceCode(invoice)
  // A promotion code counts on the invoice that starts a subscription, and on no other: one added to a
  // running subscription would hand a partner a customer the company already had. An invoice of no
  // subscription (a one-time sale's, or one sent by hand) is no sale of this product.
  const discounted =
    productConfig(product)?.promotionCodes === true &&
    subscription !== null &&
    invoice.billing_reason === "subscription_create" &&
    invoiceDiscounts(invoice).length > 0
  const test = linked ? await testRun(env, linked) : null
  if (test) {
    const credit = { code: test.code, promotionCode: null }
    const sale = paid > 0 ? () => invoiceSale(env, product, invoice, event, { id, paid, credit }) : null
    // As below: the first invoice decides, for the later ones too.
    const promotion = async () => {
      if (!productConfig(product)?.promotionCodes || !subscription) return null
      const kept = await testPromotion(env, test, subscription)
      if (!discounted) return kept
      const typed = await promotionPartner(env, product, await invoicePromotions(env, product, invoice, id), kept?.code)
      await keepTestPromotion(env, test, subscription, typed)
      return typed
    }
    return rehearse(env, product, test, id, event.created, details?.metadata, subscriptionPath, sale, promotion)
  }
  // An invoice for nothing earns nothing, but a first month free is where a promotion code is typed.
  if (paid <= 0 && !discounted) return "ignored"
  const kept =
    productConfig(product)?.promotionCodes && subscription ? await promotionCredit(env, product, subscription) : null
  if (!linked && !discounted && !kept) return "no code"
  // Before anything is read from Stripe or kept: on a shared account the sale may be another product's.
  if (
    !(await isOurSale(
      env,
      product,
      details?.metadata,
      `invoice ${id}`,
      subscriptionPath,
      linked && paid > 0 ? id : null,
    ))
  )
    return OTHER_PRODUCT

  let credit: Credit | null = kept
  if (discounted) {
    const typed = await promotionPartner(env, product, await invoicePromotions(env, product, invoice, id), kept?.code)
    // The first invoice decides, each time it is read. Sent again, one that recorded nothing (it was for
    // nothing, or was refused) moves the credit to another partner its promotion code now names, or drops
    // it if the code names none. Every other mistake is corrected in the database: an invoice that
    // recorded a sale is answered as a duplicate before it gets here, one that lists no discount never
    // reaches this step, and promotionPartner goes on counting the partner already credited.
    if (typed) await keepPromotionCredit(env, product, subscription!, typed)
    else if (kept) await dropPromotionCredit(env, product, subscription!)
    credit = typed
  }
  if (paid <= 0) return "ignored"
  credit ??= linked ? { code: linked, promotionCode: null } : null
  if (!credit) return "no code"
  return recordSale(env, invoiceSale(env, product, invoice, event, { id, paid, credit }))
}

/** An invoice as a sale credited to `credit`. */
function invoiceSale(
  env: Env,
  product: Product,
  invoice: Record<string, unknown>,
  event: StripeEvent,
  { id, paid, credit }: { id: string; paid: number; credit: Credit },
): Sale {
  // The line the payment is for gives the plan name and period. It isn't
  // always the first: a mid-cycle plan change can put a proration credit for
  // the old plan first, and a first invoice a one-off item such as a setup fee.
  const lines = ((obj(invoice.lines)?.data as unknown[] | undefined) ?? []).map(obj)
  const charged = lines.filter((l) => (num(l?.amount) ?? 0) > 0)
  const line =
    charged.find((l) => !isProration(l) && isSubscriptionLine(l)) ??
    charged.find((l) => !isProration(l)) ??
    charged[0] ??
    lines[0] ??
    null
  const paidAtUnix = num(obj(invoice.status_transitions)?.paid_at) ?? event.created
  const windowAt = unixToIso(num(obj(line?.period)?.start) ?? paidAtUnix)

  const excludingTax = num(invoice.total_excluding_tax)
  if (excludingTax === null) throw new Error(`invoice ${id} has no total_excluding_tax`)
  // Only the amount collected earns: customer credit balance can cover part
  // of the total, and amount_paid excludes it. Tax is removed in the invoice's
  // own proportion.
  const total = num(invoice.total)
  const basis = total !== null && total > paid ? Math.round((excludingTax * paid) / total) : excludingTax

  const chargeId = idOf(invoice.charge)
  const paymentIntent = idOf(invoice.payment_intent)
  // An invoice paid out of band has no Stripe payment, so a lookup would fail
  // on every redelivery. recordSale looks up only once it knows the sale earns,
  // so unknown codes and late renewals don't cost a Stripe call or need a key.
  const findPayments =
    !chargeId && !paymentIntent && invoice.paid_out_of_band !== true
      ? () => invoicePayments(env, product, id)
      : undefined

  return {
    id,
    product,
    ...credit,
    plan: planLabel(str(line?.description)) ?? "Subscription",
    customerRef: idOf(invoice.customer),
    chargeId,
    paymentIntent,
    findPayments,
    chargedCents: paid,
    basisCents: basis,
    currency: (str(invoice.currency) ?? "usd").toLowerCase(),
    paidAt: unixToIso(paidAtUnix),
    windowAt,
    customerEmail: str(invoice.customer_email),
  }
}

/** Not a one-off item. `type` before API version 2025-03-31, parent.type since. */
const isSubscriptionLine = (line: Record<string, unknown> | null) =>
  line?.type === "subscription" || obj(line?.parent)?.type === "subscription_item_details"

/** `proration` before API version 2025-03-31, under parent.subscription_item_details since. */
const isProration = (line: Record<string, unknown> | null) =>
  line?.proration === true || obj(obj(line?.parent)?.subscription_item_details)?.proration === true

/** "1 × Notes Team (at $9.00 / month)" becomes "Notes Team, monthly". The description never names the customer. */
export function planLabel(description: string | null): string | null {
  if (!description) return null
  const m = /^\s*\d+\s*×\s*(.+?)\s*\(at [^/]+\/\s*(\w+)\)\s*$/.exec(description)
  if (m) return `${m[1]}, ${m[2] === "year" ? "yearly" : m[2] === "month" ? "monthly" : `per ${m[2]}`}`
  return description.slice(0, 80)
}

/** Asks Stripe which payment intents (or legacy charges) paid an invoice. Usually one. */
async function invoicePayments(env: Env, product: Product, invoiceId: string): Promise<Payment[]> {
  const keyName = secretName("STRIPE_KEY", product)
  const key = env[keyName]
  if (!key) throw new Error(`${keyName} is not set, so the invoice's payment can't be looked up`)
  const payments: Payment[] = []
  for (let after: string | null = null; ;) {
    const res: Response = await fetch(
      `https://api.stripe.com/v1/invoice_payments?invoice=${encodeURIComponent(invoiceId)}&status=paid&limit=100${after ? `&starting_after=${encodeURIComponent(after)}` : ""}`,
      { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS) },
    )
    if (!res.ok) throw new Error(`Stripe returned ${res.status} for the payments of ${invoiceId}`)
    const { data = [], has_more } = (await res.json()) as {
      data?: { id?: unknown; amount_paid?: unknown; payment?: { payment_intent?: unknown; charge?: unknown } }[]
      has_more?: unknown
    }
    for (const { payment, amount_paid } of data) {
      // A legacy charge or out-of-band payment has no payment intent. Throwing for
      // that would fail every redelivery, and the sale would never be recorded.
      if (payment)
        payments.push({
          paymentIntent: idOf(payment.payment_intent),
          chargeId: idOf(payment.charge),
          amount: num(amount_paid) ?? 0,
        })
    }
    if (has_more !== true) break
    after = str(data.at(-1)?.id)
    if (!after) throw new Error(`Stripe's list of the payments of ${invoiceId} can't be followed to its next page`)
  }
  // Stripe may not have recorded the payment yet; throwing gets the event retried.
  if (payments.length === 0) throw new Error(`no paid payment found for ${invoiceId}`)
  return payments
}

/**
 * A one-time sale. The partner's code arrives as metadata.referral_code, or as
 * client_reference_id unless codeIn is "metadata" (the site uses that field
 * itself). With promotionCodes, a partner's promotion code on the session
 * counts ahead of either. The basis is what the buyer paid less tax, after any
 * promotion code, so no commission is paid on a discount.
 */
async function checkoutSession(
  env: Env,
  product: Product,
  session: Record<string, unknown>,
  event: StripeEvent,
): Promise<string> {
  const { linked } = sessionCode(product, session)
  const test = linked && isPurchase(session) ? await testRun(env, linked) : null
  if (session.payment_status !== "paid" && !(test && session.payment_status === "no_payment_required")) return "ignored"
  const paymentIntent = idOf(session.payment_intent)
  const total = num(session.amount_total)
  const sessionId = str(session.id)
  const sessionPath = sessionId && `checkout/sessions/${encodeURIComponent(sessionId)}`
  const paid = paymentIntent !== null && total !== null && total > 0 ? { paymentIntent, total } : null
  const discounted = productConfig(product)?.promotionCodes === true && sessionDiscounted(session)
  const typedCode = async () =>
    discounted ? promotionPartner(env, product, await sessionPromotions(env, product, session)) : null
  if (test) {
    const id = paymentIntent ?? sessionId ?? ""
    const credit = { code: test.code, promotionCode: null }
    const sale = paid && (() => sessionSale(product, session, event, { ...paid, credit }))
    // One for nothing credits nobody, whatever was typed, so as with a real one the code isn't read.
    const promotion = async () => (paid ? typedCode() : null)
    return rehearse(env, product, test, id, event.created, session.metadata, sessionPath, sale, promotion)
  }
  if (!paid) return "ignored"
  // This delivery decides afresh whether the sale is listed as not recorded.
  await clearUnrecorded(env, paid.paymentIntent, product)
  if (!linked && !discounted) return "no code"
  // Before anything is read from Stripe: on a shared account the sale may be another product's.
  if (
    !(await isOurSale(
      env,
      product,
      session.metadata,
      `checkout session ${sessionId ?? "(no id)"}`,
      sessionPath,
      linked ? paid.paymentIntent : null,
    ))
  )
    return OTHER_PRODUCT
  const credit: Credit | null = (await typedCode()) ?? (linked ? { code: linked, promotionCode: null } : null)
  if (!credit) return "no code"
  return recordSale(env, sessionSale(product, session, event, { ...paid, credit }))
}

/** A Checkout Session as a sale credited to `credit`. */
function sessionSale(
  product: Product,
  session: Record<string, unknown>,
  event: StripeEvent,
  { paymentIntent, total, credit }: { paymentIntent: string; total: number; credit: Credit },
): Sale {
  const tax = num(obj(session.total_details)?.amount_tax) ?? 0
  return {
    id: paymentIntent,
    product,
    ...credit,
    codeFromReference: credit.promotionCode === null && !sessionCode(product, session).stamped,
    plan: capitalize(productConfig(product)?.item || "purchase"),
    customerRef: idOf(session.customer),
    chargeId: null,
    paymentIntent,
    chargedCents: total,
    basisCents: total - tax,
    currency: (str(session.currency) ?? "usd").toLowerCase(),
    paidAt: unixToIso(event.created),
    windowAt: unixToIso(event.created),
    customerEmail: str(obj(session.customer_details)?.email) ?? str(session.customer_email),
  }
}
