/** Refunds and disputes. */

import { type ChargeUpdate, chargeAmountKnown, disputeTakes, unclearRefundTotals, updateCharge } from "../commissions"
import { type Product, productConfig, secretName } from "../config"
import type { Env } from "../env"
import { readCharge } from "./api"
import { AMOUNT_UNKNOWN } from "./outcomes"

/**
 * Replaces the ledger's guesses at refund totals and disputed shares (see unclearRefundTotals)
 * with what Stripe says. A webhook passes its charge and product, and an error
 * Stripe may recover from is thrown so the event is redelivered. The daily run
 * passes neither and takes the next batch of charges still unclear, which is
 * how a key added or fixed later takes effect.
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
  // Stripe's answer is dated when it was asked for, so a report that arrives
  // meanwhile is newer and wins. To count as newer than the shared second
  // itself, the question has to be asked after that second is over.
  const msLeft = tiedAt === null ? 0 : (tiedAt + 1) * 1000 - Date.now()
  if (msLeft > 0) await new Promise((done) => setTimeout(done, msLeft))
  const read = await readCharge(key, chargeId)
  // Asking again would get the same answer. The daily run asks again anyway, in case the key is fixed.
  if ("refused" in read) {
    return console.error(
      `[stripe:${product}] ${guess}, and ${keyName} can't read the charge (Stripe returned ${read.refused})`,
    )
  }
  await updateCharge(env, { id: chargeId, ...read })
}

/**
 * Records a dispute. Its event gives the disputed amount but not the charge's, and a subscription payment can
 * pay several invoices, so what this one was paid doesn't tell either: the charge is read from Stripe. If the
 * key can't read it, the ledger goes by the sales it has on that payment, and the daily run asks again (see
 * settleRefundTotals). A one-time sale's payment is all its own.
 *
 * Returns the outcome. One that rests on that guess isn't stored, so resending the event asks again too.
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
  // The dispute is on record, so nothing disputed is paid out meanwhile. The redelivery asks again.
  if (failure) throw failure
  if (!problem) return "charge updated"
  console.warn(
    `[stripe:${product}] the amount of disputed charge ${update.id} isn't known, so its commission may be too low until it is. ${problem}.`,
  )
  return AMOUNT_UNKNOWN
}
