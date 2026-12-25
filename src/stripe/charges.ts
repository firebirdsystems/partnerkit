/** Refunds and disputes. */

import { type ChargeUpdate, chargeAmountKnown, disputeTakes, unclearRefundTotals, updateCharge } from "../commissions"
import { type Product, productConfig, secretName } from "../config"
import type { Env } from "../env"
import { readCharge } from "./api"
import { AMOUNT_UNKNOWN } from "./outcomes"

/**
 * Replaces guessed refund totals and disputed shares (see unclearRefundTotals) with Stripe's own.
 * For a webhook's charge, errors are thrown so the event is redelivered. The daily run names no
 * charge and works through those still unclear, so a key added later takes effect.
 */
export async function settleRefundTotals(env: Env, only?: { charge: string; product: Product }): Promise<void> {
  for (const unclear of await unclearRefundTotals(env, only?.charge ?? null)) {
    try {
      await settleRefundTotal(env, only?.product ?? unclear.product, unclear.charge, unclear.at)
    } catch (err) {
      if (only) throw err
      console.error(`[stripe:${unclear.product}] reading charge ${unclear.charge} failed:`, (err as Error).message)
    }
  }
}

async function settleRefundTotal(env: Env, product: Product, chargeId: string, tiedAt: number | null): Promise<void> {
  const keyName = secretName("STRIPE_KEY", product)
  const key = env[keyName]
  const guess =
    tiedAt === null
      ? `the share of ${chargeId} that is disputed is a guess: the charge's amount isn't known`
      : `the refund total of ${chargeId} is a guess: a refund and a failed refund share a second`
  if (!key) {
    return console.warn(`[stripe:${product}] ${guess}. Set ${keyName} (Charges read) to have it read from Stripe.`)
  }
  // The answer is dated when it was asked for, and has to be newer than the shared second to
  // replace it.
  const msLeft = tiedAt === null ? 0 : (tiedAt + 1) * 1000 - Date.now()
  if (msLeft > 0) await new Promise((done) => setTimeout(done, msLeft))
  const read = await readCharge(key, chargeId)
  // Don't throw, since a retry would get the same answer. The daily run asks again.
  if ("refused" in read) {
    return console.error(
      `[stripe:${product}] ${guess}, and ${keyName} can't read the charge (Stripe returned ${read.refused})`,
    )
  }
  await updateCharge(env, { id: chargeId, ...read })
}

/**
 * Records a dispute. The event doesn't give the charge's full amount, and one subscription payment
 * can cover several invoices, so the charge is read from Stripe. If that fails, the share is
 * guessed from the sales on the payment and the daily run asks again.
 */
export async function recordDispute(
  env: Env,
  product: Product,
  update: ChargeUpdate & { dispute: NonNullable<ChargeUpdate["dispute"]> },
): Promise<string> {
  const keyName = secretName("STRIPE_KEY", product)
  const key = env[keyName]
  let refunded: ChargeUpdate["refunded"]
  let failure: unknown
  let problem: string | undefined
  if (
    productConfig(product)?.sale !== "one_time" &&
    disputeTakes(update.dispute.status) &&
    !(await chargeAmountKnown(env, update.id))
  ) {
    try {
      const read = key ? await readCharge(key, update.id) : null
      if (!read) problem = `Set ${keyName}, with Charges read`
      else if ("refused" in read)
        problem = `${keyName} can't read it (Stripe returned ${read.refused}): give it Charges read`
      else refunded = read.refunded
    } catch (err) {
      failure = err
    }
  }
  await updateCharge(env, { ...update, refunded })
  // The dispute is stored, so nothing disputed is paid out while the event is retried.
  if (failure) throw failure
  if (!problem) return "charge updated"
  console.warn(
    `[stripe:${product}] the amount of disputed charge ${update.id} isn't known, so its commission may be too low until it is. ${problem}.`,
  )
  return AMOUNT_UNKNOWN
}
