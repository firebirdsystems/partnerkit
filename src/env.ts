/**
 * Bindings and settings for the Worker, written out instead of taken from @cloudflare/workers-types
 * so the tests can run it under Node with an in-memory D1. Every field is optional: each route
 * answers 503 when what it needs is missing, so one missing secret can't take the other routes down.
 */

import { program } from "./config"
import type { D1Database } from "./d1"

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void
}

export type { Product } from "./config"

export interface Env {
  DB?: D1Database

  /** The signing secret (whsec_...) of a product's webhook endpoint, named after its id: STRIPE_WEBHOOK_SECRET_NOTES. */
  [webhookSecret: `STRIPE_WEBHOOK_SECRET_${string}`]: string | undefined
  /**
   * A restricted Stripe key for a product, like STRIPE_KEY_NOTES. A subscription product needs
   * Invoices read: an invoice event doesn't name its payment, so the webhook asks Stripe which
   * payment intent paid it, to match later refunds and disputes. A product with a stripeAccount
   * needs Subscriptions read (subscription) or Checkout Sessions read (one_time). A product with
   * promotionCodes needs Promotion Codes read, and Checkout Sessions read if it is one_time. With Charges
   * read, a charge's amount and refund total are read from Stripe when the events leave them unclear:
   * a subscription product should have it, or a partial dispute can take back too much.
   */
  [stripeKey: `STRIPE_KEY_${string}`]: string | undefined

  /** "1" accepts test-mode Stripe events, for local dev or a staging deploy. Leave it unset in production. */
  ALLOW_TEST_EVENTS?: string

  /** The Cloudflare Access team domain, like "your-team.cloudflareaccess.com". */
  ACCESS_TEAM_DOMAIN?: string
  /** The Application Audience (AUD) tag of the Access application protecting /admin. */
  ACCESS_AUD?: string

  /**
   * Cloudflare Email Service, for login links, the welcome email and application notices. The
   * email option of createProgram takes its place.
   */
  EMAIL?: SendEmail
  /** The From address, on a domain set up with the service that sends, like "partners@example.com". */
  EMAIL_FROM?: string
  /** The API key for Resend, if the email option uses it. */
  RESEND_API_KEY?: string
  /** Where new applications are announced. */
  ADMIN_EMAIL?: string
  /** Overrides the config's site, for a staging deploy or the tests. */
  SITE_ORIGIN?: string

  /** The secret key of a Cloudflare Turnstile widget. Set, every application must pass its check (docs/turnstile.md). */
  TURNSTILE_SECRET?: string
  /** That widget's site key, for the built-in program page. A form on another site has it in its own HTML. */
  TURNSTILE_SITEKEY?: string

  /** Per-IP and per-email limits on login links, applications and the feed. Unset means unlimited (tests, local dev). */
  LOGIN_LIMITER?: RateLimit
  APPLY_LIMITER?: RateLimit
  FEED_LIMITER?: RateLimit
}

/**
 * The send_email binding (Cloudflare Email Service), or another service in its place. Only the
 * structured form is declared. send() throws when the message isn't accepted. An error whose `code` is
 * "not_offered" says that nothing can be sent for now, so an email to every partner stops and waits.
 */
export interface SendEmail {
  send(message: {
    to: string | string[]
    from: string | { email: string; name: string }
    subject: string
    text: string
    html?: string
    replyTo?: string
  }): Promise<{ messageId: string }>
}

export interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

/**
 * The company site's origin: SITE_ORIGIN if it is set and not empty, otherwise the config's site.
 * SITE_ORIGIN is typed by hand, so it is reduced to a URL origin here, which drops capitals, ":443"
 * and any trailing slash or path. If it isn't a URL, an error is logged and the config's site is used.
 */
export function siteOrigin(env: Env): string {
  const fallback = program().site.replace(/\/+$/, "")
  if (!env.SITE_ORIGIN) return fallback
  try {
    const { origin } = new URL(env.SITE_ORIGIN)
    if (origin !== "null") return origin
  } catch {
    /* reported below */
  }
  console.error(
    `[config] SITE_ORIGIN is not a valid URL like "https://example.com"; using the config's site, ${fallback}`,
  )
  return fallback
}

export const siteUrl = (env: Env, path: string) => `${siteOrigin(env)}${path}`
