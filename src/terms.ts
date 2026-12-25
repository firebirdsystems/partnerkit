/** The program's terms in words, for the portal, the admin and the public program page. */

import { minimumPayout } from "./commissions"
import { productConfig, productName } from "./config"
import { money, percent } from "./html"
import type { Terms } from "./partner-data"

/** "A", "A or B", "A, B or C". */
const joinOr = (items: string[]) =>
  items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`

/** "20%", or "$15.00 or €14.00". */
export const payLabel = (t: Pick<Terms, "rate_bps" | "amounts">): string =>
  t.amounts ? joinOr(Object.entries(t.amounts).map(([currency, cents]) => money(cents, currency))) : percent(t.rate_bps)

/** Whether spec 1 can express the terms. */
export const isPlain = (t: Terms): boolean => t.amounts === null && t.payments === null

/** For the program description and /feed/v1/terms. */
export const exactTerms = (t: Terms) => ({
  ...(t.amounts ? { amounts: t.amounts } : { rate_bps: t.rate_bps }),
  ...(t.payments === null ? { months: t.months } : { payments: t.payments }),
  hold_days: t.hold_days,
})

/**
 * For the feed's v1 summary, whose fields can't change: a fixed amount shows as a rate of 0, and
 * first payment only as one month.
 */
export const summaryTerms = (t: Terms) => ({
  rate_bps: t.rate_bps,
  months: t.payments === null ? t.months : 1,
  hold_days: t.hold_days,
})

/** One product's terms as a sentence or two, with the partner's own rate or amounts. */
export function termsText(t: Terms): string {
  const product = productConfig(t.product)
  const name = productName(t.product)
  const currencies = Object.keys(t.amounts ?? {})
  const share = t.amounts ? payLabel(t) : `${percent(t.rate_bps)} of what the customer pays, before tax`
  let fixed = ""
  if (currencies.length === 1)
    fixed = ` The amount is the same whatever the customer pays. Only a payment in ${currencies[0]!.toUpperCase()} earns it.`
  else if (currencies.length > 1)
    fixed =
      " The amount is the same whatever the customer pays, and goes by the currency they pay in. A payment in another currency earns nothing."
  // See passesOver in commissions.ts.
  const changes = " A charge between renewals, such as for an added seat or a change of plan, isn't a payment here."
  const hold = `Each commission is held ${t.hold_days} days before it can be paid out.`
  const note = product?.termsNote ? ` ${product.termsNote}` : ""
  const rest = `${fixed} ${hold}${note}`
  // A product removed from the config has no sale kind, so go by its limits.
  const subscription = product ? product.sale === "subscription" : t.months !== null || t.payments !== null
  if (!subscription)
    return `${name}: ${share}, once, on each ${product?.item ? `${product.item} sold` : "sale"}.${rest}`
  // Both limits are per customer, not per subscription (see saveSale).
  if (t.payments !== null) {
    const which = t.payments === 1 ? "first subscription payment" : `first ${t.payments} subscription payments`
    return `${name}: ${share}, on the ${which} of each customer you refer, and on none after. A customer who cancels and comes back does not count again.${changes}${rest}`
  }
  const every = t.amounts ? changes : ""
  if (!t.months)
    return `${name}: ${share}, on every subscription payment for as long as each subscription you refer lasts.${every}${rest}`
  const span = t.months === 1 ? "month" : `${t.months} months`
  return `${name}: ${share}, on every subscription payment in the ${span} from that customer's first commissioned payment. A customer who cancels and comes back does not start a new ${span}.${every}${rest}`
}

/**
 * The terms every product shares, with the minimum payout in each currency the partner earns in, or
 * in US dollars as an example if there are none.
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
