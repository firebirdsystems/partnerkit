/** Where a partner's code is on an invoice or a Checkout Session. */

import { normalizeCode } from "../codes"
import { type Product, productConfig } from "../config"
import { obj } from "./event"

/** Where a subscription's metadata is on its invoice: see subscriptionInvoice. */
export const subscriptionDetails = (invoice: Record<string, unknown>) =>
  obj(obj(invoice.parent)?.subscription_details) ?? obj(invoice.subscription_details)

export const invoiceCode = (invoice: Record<string, unknown>) =>
  normalizeCode(obj(subscriptionDetails(invoice)?.metadata)?.referral_code)

/** The code on a Checkout Session; `stamped` only if it is in the metadata. */
export function sessionCode(product: Product, session: Record<string, unknown>) {
  const stamped = normalizeCode(obj(session.metadata)?.referral_code)
  const linked =
    stamped ?? (productConfig(product)?.codeIn === "metadata" ? null : normalizeCode(session.client_reference_id))
  return { stamped, linked }
}

/** Not a session that starts a subscription or only saves a card. */
export const isPurchase = (session: Record<string, unknown>) =>
  session.mode !== "subscription" && session.mode !== "setup"
