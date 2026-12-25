/** One-time sales, from Checkout Sessions. */

import { type Credit, type Sale, clearUnrecorded, recordSale } from "../commissions"
import { type Product, productConfig } from "../config"
import type { Env } from "../env"
import { testRun } from "../test-referral"
import { isPurchase, sessionCode } from "./codes"
import { type StripeEvent, idOf, num, obj, str, unixToIso } from "./event"
import { OTHER_PRODUCT } from "./outcomes"
import { isOurSale } from "./ownership"
import { promotionPartner, sessionDiscounted, sessionPromotions } from "./promotions"
import { rehearse } from "./rehearsal"

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/**
 * A one-time sale. The partner's code arrives as metadata.referral_code, or as
 * client_reference_id unless codeIn is "metadata" (the site uses that field
 * itself). With promotionCodes, a partner's promotion code on the session
 * counts ahead of either. The basis is what the buyer paid less tax, after any
 * promotion code, so no commission is paid on a discount.
 */
export async function checkoutSession(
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
