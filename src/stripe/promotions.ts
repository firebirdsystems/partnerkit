/** Crediting a sale by a partner's Stripe promotion code. */

import { normalizeCode } from "../codes"
import { type Credit, isActivePartnerCode, isCampaignOf, samePartner } from "../commissions"
import type { Product } from "../config"
import type { Env } from "../env"
import { stripeRead } from "./api"
import { num, obj, str } from "./event"

/** More promotion codes than this on one sale aren't looked at. */
const MAX_PROMOTIONS = 10

/** The promotion codes among discounts, each an id or an expanded object. */
const promotionsOf = (discounts: unknown): unknown[] =>
  (Array.isArray(discounts) ? discounts : []).map((d) => obj(d)?.promotion_code).filter((p) => str(p) || obj(p))

/**
 * The partner whose promotion code a sale was paid with, or null. A promotion code is a partner's
 * if its metadata.referral_code is an active partner's code, or its text is their current code. Any
 * other credits nobody, and the link's code still counts.
 *
 * `linked` is the link's code. If it is a campaign of the partner the promotion code credits, the
 * campaign keeps the sale, unless the promotion code names a campaign itself. A newsletter can have
 * both the campaign's link and "use code SARAH".
 *
 * `kept` is the code the subscription is already credited to, when its first invoice is read again.
 */
export async function promotionPartner(
  env: Env,
  product: Product,
  promotions: unknown[],
  linked: string | null,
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
    // Metadata names a partner on purpose, so any of their codes will do, a campaign's included.
    // Text may match by coincidence, so it has to be their current main code. For the partner already
    // credited (`kept`), neither has to be active or current: changing code or being disabled for a
    // while shouldn't lose them the subscription.
    const stated = normalizeCode(obj(promotion.metadata)?.referral_code)
    const spelled = normalizeCode(typed)
    const code =
      stated && ((kept !== null && (await samePartner(env, stated, kept))) || (await isActivePartnerCode(env, stated)))
        ? stated
        : spelled &&
            (spelled === kept ||
              (kept !== null && (await isCampaignOf(env, spelled, kept))) ||
              (await isActivePartnerCode(env, spelled, true)))
          ? spelled
          : null
    if (!code) continue
    const campaign = linked !== null && (await isCampaignOf(env, code, linked))
    return { code: campaign ? linked : code, promotionCode: typed.slice(0, 200) }
  }
  return null
}

/**
 * An invoice's promotion codes. The event only has discount ids, which can't be fetched on their
 * own, so the invoice is read again with them expanded.
 */
export async function invoicePromotions(env: Env, product: Product, invoice: Record<string, unknown>, id: string) {
  const discounts = invoiceDiscounts(invoice)
  if (!discounts.some((d) => typeof d === "string")) return promotionsOf(discounts)
  const path = `invoices/${encodeURIComponent(id)}?expand[]=discounts.promotion_code`
  return promotionsOf((await stripeRead(env, product, path, `invoice ${id}'s promotion code can't be read`)).discounts)
}

export const invoiceDiscounts = (invoice: Record<string, unknown>): unknown[] =>
  Array.isArray(invoice.discounts) ? invoice.discounts : invoice.discount ? [invoice.discount] : []

/** Whether a session may have used a promotion code: it lists one, or has a discount it doesn't explain. */
export const sessionDiscounted = (session: Record<string, unknown>) =>
  Array.isArray(session.discounts) && session.discounts.length > 0
    ? promotionsOf(session.discounts).length > 0
    : (num(obj(session.total_details)?.amount_discount) ?? 0) > 0

/**
 * A Checkout Session's promotion codes. Events list discounts since API version 2025-01-27. For
 * older ones that show a discount, the session is read from Stripe.
 */
export async function sessionPromotions(env: Env, product: Product, session: Record<string, unknown>) {
  const id = str(session.id)
  if ((Array.isArray(session.discounts) && session.discounts.length > 0) || !id) return promotionsOf(session.discounts)
  const path = `checkout/sessions/${encodeURIComponent(id)}?expand[]=total_details.breakdown`
  const read = await stripeRead(env, product, path, `checkout session ${id}'s promotion code can't be read`)
  const breakdown = obj(obj(read.total_details)?.breakdown)?.discounts
  return promotionsOf((Array.isArray(breakdown) ? breakdown : []).map((d) => obj(d)?.discount))
}
