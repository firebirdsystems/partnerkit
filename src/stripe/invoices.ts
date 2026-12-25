/** Subscription sales, from invoice.paid. */

import {
  type Credit,
  type Sale,
  clearUnrecorded,
  dropPromotionCredit,
  keepPromotionCredit,
  promotionCredit,
  recordSale,
} from "../commissions"
import { type Product, productConfig } from "../config"
import type { Env } from "../env"
import { keepTestPromotion, testPromotion, testRun } from "../test-referral"
import { invoicePayments } from "./api"
import { invoiceCode, subscriptionDetails } from "./codes"
import { type StripeEvent, idOf, num, obj, str, unixToIso } from "./event"
import { OTHER_PRODUCT } from "./outcomes"
import { isOurSale } from "./ownership"
import { invoiceDiscounts, invoicePromotions, promotionPartner } from "./promotions"
import { rehearse } from "./rehearsal"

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
export async function subscriptionInvoice(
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
