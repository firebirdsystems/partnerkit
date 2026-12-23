/** Currency amounts, stored in the smallest unit (cents). */

/**
 * The currencies Stripe's amounts don't count in hundredths. Not taken from Intl, which gives the decimals
 * people write: none for huf, isk, ugx, idr or cop, whose Stripe amounts are in hundredths all the same.
 */
const ZERO_DECIMAL = new Set("bif clp djf gnf jpy kmf krw mga pyg rwf vnd vuv xaf xof xpf".split(" "))
const THREE_DECIMAL = new Set("bhd jod kwd omr tnd".split(" "))

/** Decimal places of the smallest unit Stripe uses for a currency: 2 for usd, 0 for jpy, 3 for kwd. */
export function currencyDigits(currency: string): number {
  const code = currency.toLowerCase()
  return ZERO_DECIMAL.has(code) ? 0 : THREE_DECIMAL.has(code) ? 3 : 2
}

/** 3000 usd → "30.00": an amount in the currency's main unit, as plain digits. */
export function toUnits(cents: number, currency: string): string {
  const digits = currencyDigits(currency)
  return (cents / 10 ** digits).toFixed(digits)
}

/** "30.00" usd → 3000, the reverse of toUnits. Null unless it is a plain amount the currency can hold. */
export function fromUnits(amount: string, currency: string): number | null {
  const digits = currencyDigits(currency)
  const m = /^(\d+)(?:\.(\d+))?$/.exec(amount)
  if (!m || (m[2] ?? "").length > digits) return null
  const cents = Number(m[1] + (m[2] ?? "").padEnd(digits, "0"))
  return Number.isSafeInteger(cents) ? cents : null
}
