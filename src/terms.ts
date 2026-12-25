/** The program's terms in words, for the portal and the public program page. */

import { minimumPayout } from "./commissions"
import { productConfig, productName } from "./config"
import { money, percent } from "./html"
import type { Terms } from "./partner-data"

/** One product's terms as a sentence, at the partner's own rate. */
export function termsText(t: Terms): string {
  const product = productConfig(t.product)
  const name = productName(t.product)
  const share = `${percent(t.rate_bps)} of what the customer pays, before tax`
  const hold = `Each commission is held ${t.hold_days} days before it can be paid out.`
  const note = product?.termsNote ? ` ${product.termsNote}` : ""
  // A product removed from the config has no sale kind; go by whether its terms have a month limit.
  const subscription = product ? product.sale === "subscription" : t.months !== null
  if (!subscription)
    return `${name}: ${share}, once, on each ${product?.item ? `${product.item} sold` : "sale"}. ${hold}${note}`
  if (!t.months)
    return `${name}: ${share}, on every subscription payment for as long as each subscription you refer lasts. ${hold}${note}`
  // The window is per customer, not per subscription (see recordSale).
  const span = t.months === 1 ? "month" : `${t.months} months`
  return `${name}: ${share}, on every subscription payment in the ${span} from that customer's first commissioned payment. A customer who cancels and comes back does not start a new ${span}. ${hold}${note}`
}

/**
 * The terms every product shares, with the payout minimum in each currency the
 * partner earns in. With no currencies (the public page, or a partner with no
 * sales yet) the US dollar minimum is given as an example.
 */
export function commonTerms(currencies: string[]): string[] {
  const minima = currencies.map((c) => money(minimumPayout(c), c))
  const threshold =
    minima.length === 0
      ? `once your payable balance reaches the minimum (${money(minimumPayout("usd"), "usd")} for sales in US dollars)`
      : minima.length === 1
        ? `once your payable balance reaches ${minima[0]}`
        : `once your payable balance in a currency reaches its minimum (${minima.join(", ")})`
  return [
    "The hold lets refunds and chargebacks settle. A refund or chargeback takes back the same share of the commission as it does of the payment; if it was already paid out, the difference comes off your next payout.",
    `Payouts are monthly, through PayPal, ${threshold}. Smaller balances roll over.`,
    "Buying through your own link doesn't earn a commission.",
  ]
}
