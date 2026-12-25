/**
 * Stripe webhooks, one endpoint per product.
 *
 *   POST /webhooks/<product id>
 *     subscription product   invoice.paid
 *     one_time product       checkout.session.completed, checkout.session.async_payment_succeeded
 *     both                   charge.refunded, refund.updated, refund.failed, charge.refund.updated,
 *                            charge.dispute.*
 *
 * The signature is checked against the secret of the product in the path, so
 * an event can't be credited to another product. Products that share a Stripe
 * account each receive every sale; saleVerdict decides whose it is.
 *
 * A product with promotionCodes also credits a sale by the promotion code the
 * customer paid with: see promotionPartner.
 *
 * What arrives while the owner is testing a referral is noted for the admin's
 * Test page, and a sale with the test's code goes to rehearse, not the ledger.
 */

import { recordRefundFailure, updateCharge } from "../commissions"
import { type Product, isProduct, productConfig, secretName } from "../config"
import type { Env } from "../env"
import { json, readCapped } from "../http"
import { webhookHeard } from "../program-info"
import { badSignature, eventHeard } from "../test-referral"
import { now } from "../time"
import { recordDispute, settleRefundTotals } from "./charges"
import { type StripeEvent, idOf, num, str } from "./event"
import { subscriptionInvoice } from "./invoices"
import { AMOUNT_UNKNOWN, OTHER_PRODUCT, TEST_REFERRAL } from "./outcomes"
import { noteUncoded } from "./rehearsal"
import { checkoutSession } from "./sessions"
import { STRIPE_SIGNATURE, verifyStripeSignature } from "./signature"

const MAX_WEBHOOK_BYTES = 512 * 1024

export async function handleWebhook(req: Request, env: Env, product: Product): Promise<Response> {
  const secret = env[secretName("STRIPE_WEBHOOK_SECRET", product)]
  // A product removed from the config keeps its endpoint while its secret is
  // set, so refunds and disputes on its past sales still arrive. New sales for
  // it are ignored.
  if (!secret && !isProduct(product)) return json({ error: "Not found." }, 404)
  if (!env.DB || !secret) return json({ error: "Not configured." }, 503)

  const payload = await readCapped(req, MAX_WEBHOOK_BYTES)
  if (payload === null) {
    console.error(`[stripe:${product}] rejected a webhook body over the size limit`)
    return json({ error: "Payload too large." }, 413)
  }
  if (!(await verifyStripeSignature(payload, req.headers.get("Stripe-Signature"), secret))) {
    // Without one of Stripe's shape it isn't Stripe, so it says nothing about the secret and costs no query.
    if (STRIPE_SIGNATURE.test(req.headers.get("Stripe-Signature") ?? "")) await badSignature(env, product)
    return json({ error: "Invalid signature." }, 400)
  }

  let event: StripeEvent
  try {
    event = JSON.parse(payload) as StripeEvent
  } catch {
    return json({ error: "Invalid JSON." }, 400)
  }
  // For the public status: the endpoint and its secret work, whatever the event.
  await webhookHeard(env, product)
  // Acknowledge a test-mode event in production so Stripe stops retrying, but don't act on it.
  const acted = event.livemode || env.ALLOW_TEST_EVENTS === "1"
  await eventHeard(env, product, productConfig(product)?.sale, event.type, acted)
  if (!acted) return json({ received: true, ignored: "test mode" })

  const seen = await env.DB.prepare("SELECT 1 FROM events WHERE account = ? AND id = ?").bind(product, event.id).first()
  if (seen) return json({ received: true, duplicate: true })

  let outcome: string
  try {
    outcome = await dispatch(env, product, event)
  } catch (err) {
    // Stripe redelivers on a 5xx, with backoff, for up to three days.
    console.error(`[stripe:${product}] ${event.type} ${event.id} failed:`, (err as Error).message)
    await noteUncoded(env, product, event, null)
    return json({ error: "Not handled; will retry." }, 500)
  }
  await noteUncoded(env, product, event, outcome)

  // Ignored events aren't stored. If one was ignored because of a config
  // mistake (a subscription product set as one_time), resending it from Stripe
  // after the fix must reach the handler.
  // The same goes for a sale that recorded nothing: once its code is added, its
  // partner enabled or the terms changed, a resend must be able to record it.
  if (NOT_STORED.has(outcome)) return json({ received: true, outcome })

  // Every handler is idempotent, so a redelivery racing this insert is harmless.
  await env.DB.prepare("INSERT INTO events (account, id, type, handled_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING")
    .bind(product, event.id, event.type, now())
    .run()
  return json({ received: true, outcome })
}

/** Outcomes a resent event can improve on, so the event isn't marked as handled. All but AMOUNT_UNKNOWN wrote nothing. */
const NOT_STORED = new Set([
  "ignored",
  OTHER_PRODUCT,
  AMOUNT_UNKNOWN,
  TEST_REFERRAL,
  "no code",
  "unknown_code",
  "inactive_partner",
  "outside_window",
  "no_program",
])

async function dispatch(env: Env, product: Product, event: StripeEvent): Promise<string> {
  const object = event.data.object
  const sale = productConfig(product)?.sale
  switch (event.type) {
    case "invoice.paid":
      return sale === "subscription" ? subscriptionInvoice(env, product, object, event) : "ignored"
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      // A subscription's sale is recorded from its invoice; the session would count it twice.
      return sale === "one_time" ? checkoutSession(env, product, object, event) : "ignored"
    case "charge.refunded": {
      const id = str(object.id)
      const amount = num(object.amount)
      const refunded = num(object.amount_refunded)
      if (!id || amount === null || refunded === null) return "ignored"
      await updateCharge(env, {
        id,
        paymentIntent: idOf(object.payment_intent),
        refunded: { of: amount, amount: refunded, at: event.created },
      })
      await settleRefundTotals(env, { charge: id, product })
      return "charge updated"
    }
    // Stripe sends charge.refund.updated (deprecated) only for some refunds, and
    // refund.* for all. One failure can arrive as several of them, which is harmless.
    case "refund.updated":
    case "refund.failed":
    case "charge.refund.updated": {
      // Only a refund that didn't go through matters: the money stayed with us.
      const status = str(object.status)
      if (status !== "failed" && status !== "canceled") return "ignored"
      const id = str(object.id)
      const charge = idOf(object.charge)
      const amount = num(object.amount)
      const created = num(object.created)
      if (!id || !charge || amount === null || created === null) return "ignored"
      await recordRefundFailure(env, { id, chargeId: charge, amount, created, failedAt: event.created })
      await settleRefundTotals(env, { charge, product })
      return "charge updated"
    }
    case "charge.dispute.created":
    case "charge.dispute.updated":
    case "charge.dispute.closed": {
      const id = str(object.id)
      const charge = idOf(object.charge)
      const status = str(object.status)
      const amount = num(object.amount)
      if (!id || !charge || !status || amount === null) return "ignored"
      return recordDispute(env, product, {
        id: charge,
        paymentIntent: idOf(object.payment_intent),
        dispute: { id, amount, status, at: event.created },
      })
    }
    default:
      return "ignored"
  }
}
