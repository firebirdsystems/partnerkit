/** Which product a sale belongs to, when several share a Stripe account. */

import { noteUnrecorded } from "../commissions"
import { type Product, productConfig, secretName } from "../config"
import type { Env } from "../env"
import { currentMetadata } from "./api"
import { obj, str } from "./event"

export const referralProduct = (metadata: unknown) => str(obj(metadata)?.referral_product)?.trim().toLowerCase() || null

/** `problem` is null when another endpoint records the sale; otherwise it is logged. */
type Verdict = { take: true } | { take: false; problem: string | null }

/**
 * Decides whether a sale belongs to this product. `named` is the product id
 * from the sale's metadata.referral_product, or null.
 *
 * A product with a stripeAccount takes only sales that name it. A product
 * without one takes every sale its endpoint receives, except one naming a
 * same-kind product that has a stripeAccount: that config is half set up, and
 * taking the sale would credit it to whichever endpoint received it first.
 */
export function saleVerdict(env: Env, product: Product, named: string | null): Verdict {
  const config = productConfig(product)
  if (!config) return { take: false, problem: null }
  if (named === product) return { take: true }
  const other = named === null ? undefined : productConfig(named)
  const sameKind = other?.sale === config.sale
  if (config.stripeAccount === undefined) {
    return sameKind && other.stripeAccount !== undefined
      ? {
          take: false,
          problem: `is for product ${JSON.stringify(named)}, which has stripeAccount ${JSON.stringify(other.stripeAccount)}, but this product has no stripeAccount`,
        }
      : { take: true }
  }
  if (sameKind && other.stripeAccount === config.stripeAccount) {
    // Silent only if that product's endpoint is set up to record it.
    const theirSecret = secretName("STRIPE_WEBHOOK_SECRET", named!)
    return {
      take: false,
      problem: env[theirSecret]
        ? null
        : `is for product ${JSON.stringify(named)}, whose endpoint has no ${theirSecret}`,
    }
  }
  return {
    take: false,
    problem:
      named === null
        ? "has no metadata.referral_product"
        : `is for product ${JSON.stringify(named.slice(0, 40))}, which is not a ${config.sale} product on Stripe account ${JSON.stringify(config.stripeAccount)}`,
  }
}

/**
 * Whether a sale is this product's. Logs a sale that no product would record.
 *
 * An event, even a resent one, carries the metadata from when it was created.
 * So before giving up on a sale, the metadata is re-read from Stripe (`path`
 * is the subscription or session) in case it was set or fixed since. A product
 * without a stripeAccount does this only if it has a key. `noteAs` is the id the
 * sale would be recorded under, for the admin's list of sales not recorded, or
 * null for a sale no link's code named: one that only carries a discount may be
 * nobody's, and what its promotion code is isn't read for another product's sale.
 */
export async function isOurSale(
  env: Env,
  product: Product,
  metadata: unknown,
  what: string,
  path: string | null,
  noteAs: string | null,
): Promise<boolean> {
  const verdict = await currentVerdict(env, product, metadata, path)
  if (verdict.take) return true
  if (verdict.problem !== null) {
    console.warn(`[stripe:${product}] ${what} was not recorded: it ${verdict.problem}`)
    await noteUnrecorded(env, product, noteAs, `it ${verdict.problem}`)
  }
  return false
}

/** saleVerdict on the event's metadata, then on what Stripe has now if the event's wouldn't do. */
export async function currentVerdict(
  env: Env,
  product: Product,
  metadata: unknown,
  path: string | null,
): Promise<Verdict> {
  const verdict = saleVerdict(env, product, referralProduct(metadata))
  if (verdict.take || verdict.problem === null || !path) return verdict
  if (productConfig(product)?.stripeAccount === undefined && !env[secretName("STRIPE_KEY", product)]) return verdict
  return saleVerdict(env, product, referralProduct(await currentMetadata(env, product, path)))
}
