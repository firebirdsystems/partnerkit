/** Validation for a partner's name and email addresses. */

import { DAY_MS } from "./time"

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

export const validEmail = (s: string) =>
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) && s.length <= 254 && !CONTROL_CHARS.test(s)

/** The name goes into email subjects and greetings, so no line breaks or other control characters. */
export const validName = (s: string) => s.length > 0 && s.length <= 200 && !CONTROL_CHARS.test(s)

/** The name, sign-in email and PayPal email from a form, with the emails lower-cased. Null when any is invalid. */
export function partnerFields(
  field: (k: string) => string,
): { name: string; email: string; paypal: string | null } | null {
  const name = field("name")
  const email = foldEmail(field("email"))
  const paypal = field("paypal_email") ? foldEmail(field("paypal_email")) : null
  if (!validName(name) || !validEmail(email) || (paypal !== null && !validEmail(paypal))) return null
  return { name, email, paypal }
}
export const PARTNER_FIELDS_HELP = "A name (one line, up to 200 characters) and a valid email are required."

/**
 * A PayPal email changed in the portal isn't paid for 7 days. A stolen session can change it,
 * and the hold gives the partner and the admin time to hear of it before money goes there.
 */
export const PAYPAL_CHANGE_HOLD_MS = 7 * DAY_MS

/** When the hold on a changed PayPal email ends, or null if there is none. */
export function paypalHeldUntil(changedAt: string | null, at = Date.now()): string | null {
  if (!changedAt) return null
  const until = Date.parse(changedAt) + PAYPAL_CHANGE_HOLD_MS
  return until > at ? new Date(until).toISOString() : null
}

export const foldEmail = (email: string) => email.trim().toLowerCase()
