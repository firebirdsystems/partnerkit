/** Reads from the Stripe API, with a product's restricted key. */

import type { ChargeUpdate, Payment } from "../commissions"
import { type Product, secretName } from "../config"
import type { Env } from "../env"
import { idOf, num, str } from "./event"

const STRIPE_TIMEOUT_MS = 10_000

const stripeGet = (key: string, path: string): Promise<Response> =>
  fetch(`https://api.stripe.com/v1/${path}`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
  })

/** Reads the current metadata of a subscription or Checkout Session from Stripe. */
export async function currentMetadata(env: Env, product: Product, path: string): Promise<unknown> {
  const keyName = secretName("STRIPE_KEY", product)
  const key = env[keyName]
  if (!key) throw new Error(`${keyName} is not set, so ${path} can't be read to find the sale's product`)
  const res = await stripeGet(key, path)
  if (!res.ok) throw new Error(`Stripe returned ${res.status} for ${path}`)
  return ((await res.json()) as { metadata?: unknown }).metadata
}

/** Reads an object from Stripe with the product's key. Throws if it can't, so the event is redelivered. */
export async function stripeRead(
  env: Env,
  product: Product,
  path: string,
  why: string,
): Promise<Record<string, unknown>> {
  const keyName = secretName("STRIPE_KEY", product)
  const key = env[keyName]
  if (!key) throw new Error(`${keyName} is not set, so ${why}`)
  const res = await stripeGet(key, path)
  if (!res.ok)
    throw new Error(`Stripe returned ${res.status} for ${path}, so ${why}. ${keyName} needs ${PROMOTION_ACCESS}.`)
  return (await res.json()) as Record<string, unknown>
}

const PROMOTION_ACCESS =
  "Promotion Codes read, with Invoices read for a subscription product or Checkout Sessions read for a one_time one"

/**
 * Reads a charge's amount and refund total from Stripe, dated when they were asked for. `refused` is the
 * status when the key can't read it. Throws on an error that a retry may get past.
 */
export async function readCharge(
  key: string,
  chargeId: string,
): Promise<{ refused: number } | Required<Pick<ChargeUpdate, "paymentIntent" | "refunded">>> {
  const askedAt = Math.floor(Date.now() / 1000)
  const res = await stripeGet(key, `charges/${encodeURIComponent(chargeId)}`)
  if (res.status === 429 || res.status >= 500) throw new Error(`Stripe returned ${res.status} for charge ${chargeId}`)
  if (!res.ok) return { refused: res.status }
  const charge = (await res.json()) as { amount?: unknown; amount_refunded?: unknown; payment_intent?: unknown }
  const amount = num(charge.amount)
  const refunded = num(charge.amount_refunded)
  if (amount === null || refunded === null) throw new Error(`Stripe returned no refund total for charge ${chargeId}`)
  return { paymentIntent: idOf(charge.payment_intent), refunded: { of: amount, amount: refunded, at: askedAt } }
}

/** Asks Stripe which payment intents (or legacy charges) paid an invoice. Usually one. */
export async function invoicePayments(env: Env, product: Product, invoiceId: string): Promise<Payment[]> {
  const keyName = secretName("STRIPE_KEY", product)
  const key = env[keyName]
  if (!key) throw new Error(`${keyName} is not set, so the invoice's payment can't be looked up`)
  const payments: Payment[] = []
  for (let after: string | null = null; ;) {
    const page = after ? `&starting_after=${encodeURIComponent(after)}` : ""
    const res = await stripeGet(
      key,
      `invoice_payments?invoice=${encodeURIComponent(invoiceId)}&status=paid&limit=100${page}`,
    )
    if (!res.ok) throw new Error(`Stripe returned ${res.status} for the payments of ${invoiceId}`)
    const { data = [], has_more } = (await res.json()) as {
      data?: { id?: unknown; amount_paid?: unknown; payment?: { payment_intent?: unknown; charge?: unknown } }[]
      has_more?: unknown
    }
    for (const { payment, amount_paid } of data) {
      // A legacy charge or out-of-band payment has no payment intent. Throwing for
      // that would fail every redelivery, and the sale would never be recorded.
      if (payment)
        payments.push({
          paymentIntent: idOf(payment.payment_intent),
          chargeId: idOf(payment.charge),
          amount: num(amount_paid) ?? 0,
        })
    }
    if (has_more !== true) break
    after = str(data.at(-1)?.id)
    if (!after) throw new Error(`Stripe's list of the payments of ${invoiceId} can't be followed to its next page`)
  }
  // Stripe may not have recorded the payment yet; throwing gets the event retried.
  if (payments.length === 0) throw new Error(`no paid payment found for ${invoiceId}`)
  return payments
}
