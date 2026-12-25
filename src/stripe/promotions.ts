/** Crediting a sale by a partner's Stripe promotion code. */

import { normalizeCode } from "../codes"
import { type Credit, isActivePartnerCode, samePartner } from "../commissions"
import type { Product } from "../config"
import type { Env } from "../env"
import { stripeRead } from "./api"
import { num, obj, str } from "./event"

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
export async function promotionPartner(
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
export async function invoicePromotions(env: Env, product: Product, invoice: Record<string, unknown>, id: string) {
  const discounts = invoiceDiscounts(invoice)
  if (!discounts.some((d) => typeof d === "string")) return promotionsOf(discounts)
  const path = `invoices/${encodeURIComponent(id)}?expand[]=discounts.promotion_code`
  return promotionsOf((await stripeRead(env, product, path, `invoice ${id}'s promotion code can't be read`)).discounts)
}

export const invoiceDiscounts = (invoice: Record<string, unknown>): unknown[] =>
  Array.isArray(invoice.discounts) ? invoice.discounts : invoice.discount ? [invoice.discount] : []

/** Whether a Checkout Session's event shows a discount that may be a promotion code's: one listed, or an amount taken off that the event doesn't account for. */
export const sessionDiscounted = (session: Record<string, unknown>) =>
  Array.isArray(session.discounts) && session.discounts.length > 0
    ? promotionsOf(session.discounts).length > 0
    : (num(obj(session.total_details)?.amount_discount) ?? 0) > 0

/**
 * A Checkout Session's promotion codes. Its event lists its discounts since API version 2025-01-27,
 * and what it lists is taken as it stands. When it lists none and shows an amount taken off, the
 * session is read from Stripe with the breakdown of its total, which every version has.
 */
export async function sessionPromotions(env: Env, product: Product, session: Record<string, unknown>) {
  const id = str(session.id)
  if ((Array.isArray(session.discounts) && session.discounts.length > 0) || !id) return promotionsOf(session.discounts)
  const path = `checkout/sessions/${encodeURIComponent(id)}?expand[]=total_details.breakdown`
  const read = await stripeRead(env, product, path, `checkout session ${id}'s promotion code can't be read`)
  const breakdown = obj(obj(read.total_details)?.breakdown)?.discounts
  return promotionsOf((Array.isArray(breakdown) ? breakdown : []).map((d) => obj(d)?.discount))
}
