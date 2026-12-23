/** What counts as a referral code. Imports nothing, so a product site can bundle it alone. */

/**
 * Letters, digits, '-' and '_', 4–64 characters, which fits Stripe's client_reference_id.
 * Also the admin forms' pattern attribute. The schema's CHECK enforces the same length.
 */
export const CODE_PATTERN = "[A-Za-z0-9_\\-]{4,64}"
export const CODE_HELP = "Codes are 4–64 letters, digits, - or _."
const CODE = new RegExp(`^${CODE_PATTERN}$`)

/** A code in its stored (lower case) form, or null when it can't be one. */
export function normalizeCode(value: unknown): string | null {
  return typeof value === "string" && CODE.test(value) ? value.toLowerCase() : null
}
