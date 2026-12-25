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
 * A subscription payment. The checkout puts the partner's code in the subscription's metadata, and
 * Stripe copies it onto every invoice: under parent.subscription_details since API version
 * 2025-03-31, under subscription_details before.
 *
 * With promotionCodes, a partner's promotion code on the first invoice takes priority over the
 * link, for the whole subscription.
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
  // Only a subscription's first invoice counts. A promotion code added later would hand a partner a
  // customer the company already had.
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
      const typed = await promotionPartner(
        env,
        product,
        await invoicePromotions(env, product, invoice, id),
        linked,
        kept?.code,
      )
      await keepTestPromotion(env, test, subscription, typed)
      return typed
    }
    return rehearse(env, product, test, id, event.created, details?.metadata, subscriptionPath, sale, promotion)
  }
  // A free first month still sets who the subscription is credited to.
  if (paid <= 0 && !discounted) return "ignored"
  const kept =
    productConfig(product)?.promotionCodes && subscription ? await promotionCredit(env, product, subscription) : null
  if (!linked && !discounted && !kept) return "no code"
  // Check this before reading from Stripe: on a shared account the sale may be another product's.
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
    const typed = await promotionPartner(
      env,
      product,
      await invoicePromotions(env, product, invoice, id),
      linked,
      kept?.code,
    )
    // The first invoice decides who is credited, each time it is delivered. If it recorded nothing
    // before, resending it can move or drop the credit.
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
  // The plan and period come from the line being paid for. It isn't always first: there may be a
  // proration credit or a setup fee before it.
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
  // Only the amount collected earns. Customer credit can cover part of the total, and tax is
  // removed in proportion.
  const total = num(invoice.total)
  const basis = total !== null && total > paid ? Math.round((excludingTax * paid) / total) : excludingTax

  const chargeId = idOf(invoice.charge)
  const paymentIntent = idOf(invoice.payment_intent)
  // An invoice paid out of band has no Stripe payment to look up. The lookup is lazy so that sales
  // that earn nothing don't need a Stripe call or a key.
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
    betweenPeriods: !startsPeriod(invoice, charged),
  }
}

/** Not a one-off item. `type` before API version 2025-03-31, parent.type since. */
const isSubscriptionLine = (line: Record<string, unknown> | null) =>
  line?.type === "subscription" || obj(line?.parent)?.type === "subscription_item_details"

/** `proration` before API version 2025-03-31, under one of the parent's details since. */
const isProration = (line: Record<string, unknown> | null) => {
  const parent = obj(line?.parent)
  return (
    line?.proration === true ||
    obj(parent?.subscription_item_details)?.proration === true ||
    obj(parent?.invoice_item_details)?.proration === true
  )
}

/**
 * Whether the invoice starts a billing period. A trial ended early arrives as an update, with a
 * subscription line that isn't a proration. A change of plan that starts a new period can't be told
 * from an added seat: Stripe marks both as prorations. Threshold invoices are left out because
 * their period is billed again at renewal.
 */
const startsPeriod = (invoice: Record<string, unknown>, charged: (Record<string, unknown> | null)[]) =>
  invoice.billing_reason === "subscription_create" ||
  invoice.billing_reason === "subscription_cycle" ||
  (invoice.billing_reason !== "subscription_threshold" && charged.some((l) => isSubscriptionLine(l) && !isProration(l)))

/** "1 × Notes Team (at $9.00 / month)" becomes "Notes Team, monthly". */
export function planLabel(description: string | null): string | null {
  if (!description) return null
  const m = /^\s*\d+\s*×\s*(.+?)\s*\(at [^/]+\/\s*(\w+)\)\s*$/.exec(description)
  if (m) return `${m[1]}, ${m[2] === "year" ? "yearly" : m[2] === "month" ? "monthly" : `per ${m[2]}`}`
  return description.slice(0, 80)
}
