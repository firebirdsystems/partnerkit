/** Test referrals: what the webhook does with a sale made from the admin's Test page. */

import {
  type Pay,
  type Sale,
  isPartnerCode,
  noAmountReason,
  passesOver,
  payOn,
  promotionCredit,
  worthOf,
} from "../commissions"
import { type Product, type TermsConfig, productConfig } from "../config"
import type { Env } from "../env"
import {
  type PromotionCredit,
  SALE_EVENTS,
  type TestRun,
  type Uncoded,
  type WorkedOut,
  isOpen,
  saleElsewhere,
  saleSeen,
  testRun,
  uncodedSale,
} from "../test-referral"
import { invoiceCode, isPurchase, sessionCode, subscriptionDetails } from "./codes"
import { type StripeEvent, idOf, str } from "./event"
import { OTHER_PRODUCT, TEST_REFERRAL } from "./outcomes"
import { currentVerdict, referralProduct, saleVerdict } from "./ownership"

/**
 * Takes a sale with a test referral's code through the same steps as a real one and notes the
 * result, without touching the ledger. `sale` is null when nothing was paid. Throws where a real
 * sale would, so Stripe retries it.
 */
export async function rehearse(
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
      const made = sale()
      const terms = productConfig(product)!.terms
      const pay = payOn(terms, made.currency)
      // In the order saveSale checks.
      if (passesOver(made, terms)) await saleSeen(env, run, id, at, { state: "between" })
      else if (!pay) await saleSeen(env, run, id, at, { state: "refused", reason: noAmountReason(made.currency) })
      else await saleSeen(env, run, id, at, { state: "worked", worked: await workOut(made, terms, pay) })
    }
  } catch (err) {
    await saleSeen(env, run, id, at, { state: "failed", reason: (err as Error).message })
    throw err
  }
  return TEST_REFERRAL
}

async function workOut(sale: Sale, terms: TermsConfig, pay: Pay): Promise<WorkedOut> {
  const { rateBps, fixedCents, payableAt, parts } = await worthOf(sale, terms, pay)
  return {
    plan: sale.plan,
    paid_at: sale.paidAt,
    payable_at: payableAt,
    currency: sale.currency,
    rate_bps: rateBps,
    fixed_cents: fixedCents,
    window_months: terms.months ?? null,
    window_payments: terms.payments ?? null,
    basis_cents: sale.basisCents,
    earned_cents: parts.reduce((sum, p) => sum + p.earnedCents, 0),
    payments: parts.length,
    first: { basis_cents: parts[0].basisCents, earned_cents: parts[0].earnedCents },
  }
}

/** Outcomes that can leave a new sale without a partner. Null means it failed. */
const UNCREDITED = new Set([null, "ignored", OTHER_PRODUCT, TEST_REFERRAL, "no code", "unknown_code"])

/**
 * Notes a new customer's sale that credited nobody. The Test page uses these to show that the
 * checkout isn't passing the code on. Never throws, so it can't change the answer to Stripe.
 */
export async function noteUncoded(
  env: Env,
  product: Product,
  event: StripeEvent,
  outcome: string | null,
): Promise<void> {
  const sale = newSale(product, event)
  if (!sale) return
  try {
    await uncodedSale(env, product, sale.id, await codeInstead(env, product, sale, outcome))
  } catch (err) {
    console.error("[test referral] not noted:", (err as Error).message)
  }
}

/** What the sale had in place of the test's code, or null if it isn't relevant to the test. */
async function codeInstead(
  env: Env,
  product: Product,
  { code, metadata, subscription }: NonNullable<ReturnType<typeof newSale>>,
  outcome: string | null,
): Promise<Uncoded | null> {
  if (!UNCREDITED.has(outcome)) return null
  const named = referralProduct(metadata)
  if (named !== null && !saleVerdict(env, product, named).take) return null
  // A free first invoice records no sale, but its promotion code may have credited a partner.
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
