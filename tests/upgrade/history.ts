/**
 * What happened at an install before it upgraded: a few months of partners, sales, refunds and a payout.
 * scripts/capture-old-installs.mjs plays it through each old release's own code and keeps the database that
 * leaves. tests/upgrade.test.ts upgrades that database and carries on, so both use the events made here.
 */
import { createHash, createHmac } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import type { ProgramConfig } from "../../src/config"
import type { D1Database } from "../../src/d1"

const ORIGIN = "https://partners.works.example"
const SECRET = "whsec_history"

/** A session Sarah had open before the upgrade. */
export const SESSION = "s".repeat(43)

/** "0.10.0" is at least "0.9.0". */
export function atLeast(version: string, than: string): boolean {
  const [a, b] = [version, than].map((v) => v.split(".").map(Number))
  const i = a.findIndex((n, at) => n !== b[at])
  return i < 0 || a[i] > b[i]
}

/** The program, with only what a release of that version can read. */
export function programAt(version: string): ProgramConfig {
  const about = { url: "https://works.example/", blurb: "Try it:" }
  return {
    company: "Example Works",
    site: "https://works.example",
    products: {
      cadence: {
        ...about,
        name: "Cadence Notes",
        sale: "subscription",
        terms: { rateBps: 2000, months: 12, holdDays: 60 },
      },
      harbor: { ...about, name: "Harbor", sale: "one_time", terms: { rateBps: 3000, months: null, holdDays: 60 } },
      ...(atLeast(version, "0.6.0") && {
        quill: {
          ...about,
          name: "Quill",
          sale: "subscription",
          terms: { amounts: { usd: 1500 }, payments: 1, holdDays: 60 },
        } as const,
      }),
    },
  }
}

export const envFor = (DB: D1Database) => ({
  DB,
  STRIPE_WEBHOOK_SECRET_CADENCE: SECRET,
  STRIPE_WEBHOOK_SECRET_HARBOR: SECRET,
  STRIPE_WEBHOOK_SECRET_QUILL: SECRET,
  STRIPE_KEY_CADENCE: "rk_history",
  STRIPE_KEY_QUILL: "rk_history",
})

/** Stripe's API, which is asked only for the payment behind an invoice: in_x was paid by pi_in_x. */
export const stripeApi = async (input: unknown): Promise<Response> => {
  const url = new URL(String(input))
  if (url.origin !== "https://api.stripe.com" || url.pathname !== "/v1/invoice_payments")
    throw new Error(`unexpected request to ${url}`)
  const invoice = url.searchParams.get("invoice")
  return Response.json({ data: [{ id: "inpay_1", amount_paid: 1, payment: { payment_intent: `pi_${invoice}` } }] })
}

const unix = (date: string) => Date.parse(date) / 1000
const event = (id: string, type: string, date: string, object: object) => ({
  id: `evt_${id}`,
  type,
  created: unix(date),
  livemode: true,
  data: { object },
})

/** A one-time sale of Harbor. */
export const purchase = (id: string, code: string, cents: number, date: string, currency = "usd") =>
  event(id, "checkout.session.completed", date, {
    id: `cs_${id}`,
    mode: "payment",
    payment_status: "paid",
    client_reference_id: code,
    payment_intent: id,
    amount_total: cents,
    currency,
    customer: `cus_${id}`,
    metadata: {},
    total_details: { amount_tax: 0, amount_discount: 0 },
  })

/** A subscription's payment, for the month that starts on the date. */
export const invoice = (id: string, code: string, customer: string, cents: number, date: string, first = false) =>
  event(id, "invoice.paid", date, {
    id,
    customer,
    amount_paid: cents,
    total: cents,
    total_excluding_tax: cents,
    currency: "usd",
    billing_reason: first ? "subscription_create" : "subscription_cycle",
    status_transitions: { paid_at: unix(date) },
    parent: { subscription_details: { subscription: `sub_${customer}`, metadata: { referral_code: code } } },
    lines: {
      data: [
        {
          amount: cents,
          description: "1 × Team (at $10.00 / month)",
          period: { start: unix(date) },
          parent: { type: "subscription_item_details", subscription_item_details: { proration: false } },
        },
      ],
    },
  })

/** The charge's refund total so far. */
export const refund = (payment: string, cents: number, refunded: number, date: string) =>
  event(`refund_${payment}_${refunded}`, "charge.refunded", date, {
    id: `ch_${payment}`,
    payment_intent: payment,
    amount: cents,
    amount_refunded: refunded,
  })

const dispute = (payment: string, cents: number, date: string) =>
  event(`dispute_${payment}`, "charge.dispute.created", date, {
    id: `dp_${payment}`,
    charge: `ch_${payment}`,
    payment_intent: payment,
    amount: cents,
    status: "needs_response",
  })

export interface Service {
  fetch(req: Request, env: any, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<Response>
}

/** Sends the event to the product's webhook. Returns what became of it. */
export async function deliver(service: Service, env: object, product: string, evt: object): Promise<string> {
  const body = JSON.stringify(evt)
  const t = Math.floor(Date.now() / 1000)
  const signature = createHmac("sha256", SECRET).update(`${t}.${body}`).digest("hex")
  const res = await service.fetch(
    new Request(`${ORIGIN}/webhooks/${product}`, {
      method: "POST",
      body,
      headers: { "Stripe-Signature": `t=${t},v1=${signature}` },
    }),
    env,
    { waitUntil() {} },
  )
  const answer = (await res.json()) as { outcome?: string; duplicate?: boolean; error?: string }
  if (!res.ok) throw new Error(`${product} answered ${res.status}: ${answer.error}`)
  return answer.duplicate ? "duplicate event" : answer.outcome!
}

/** What the history needs of a release. */
export interface Release {
  service: Service
  sweep(env: any, at?: string): Promise<number>
  recordPayout(env: any, partner: number, currency: string, ref: string, admin: string): Promise<{ ok: boolean }>
}

/** Plays the history on an empty database of that version. */
export async function play(version: string, release: Release, db: D1Database & { raw: DatabaseSync }): Promise<void> {
  const env = envFor(db)
  const { raw } = db
  const send = async (product: string, evt: object, outcome: string) => {
    const got = await deliver(release.service, env, product, evt)
    if (got !== outcome)
      throw new Error(`${version}: ${JSON.stringify(evt).slice(0, 80)} was "${got}", not "${outcome}"`)
  }

  const joined = "2026-05-01T09:00:00.000Z"
  raw.exec(`
    INSERT INTO partners (id, name, email, paypal_email, status, notes, created_at, approved_at, requested_code) VALUES
      (1, 'Sarah', 'sarah@example.com', 'sarah.pay@example.com', 'active', 'Newsletter', '${joined}', '${joined}', 'sarah'),
      (2, 'Tom', 'tom@example.com', NULL, 'active', NULL, '${joined}', '${joined}', NULL),
      (3, 'Ana', 'ana@example.com', NULL, 'pending', 'A podcast', '${joined}', NULL, 'anas');
    INSERT INTO codes (code, partner_id, created_at, disabled_at) VALUES
      ('sarahold', 1, '${joined}', '2026-05-02T09:00:00.000Z'), ('sarah', 1, '2026-05-02T09:00:00.000Z', NULL),
      ('tomtom', 2, '${joined}', NULL);
    INSERT INTO partner_rates (partner_id, product, rate_bps, set_at) VALUES (2, 'harbor', 4000, '${joined}');
    INSERT INTO feed_tokens (token_hash, partner_id, created_at, label) VALUES ('f1', 1, '${joined}', 'Dashboard');
    INSERT INTO sessions (token_hash, partner_id, created_at, expires_at) VALUES
      ('${createHash("sha256").update(SESSION).digest("hex")}', 1, '${joined}', '2099-01-01T00:00:00.000Z');`)

  // June: paid out in September, but for the sale refunded first.
  await send("cadence", invoice("in_1", "sarah", "cus_ann", 1000, "2026-06-01", true), "recorded")
  await send("harbor", purchase("pi_paid", "sarah", 30000, "2026-06-02"), "recorded")
  await send("harbor", purchase("pi_refunded", "sarah", 5000, "2026-06-03"), "recorded")
  await send("harbor", refund("pi_refunded", 5000, 5000, "2026-06-10"), "charge updated")
  await release.sweep(env, "2026-09-01T00:00:00.000Z")
  const paid = await release.recordPayout(env, 1, "usd", "PAYPAL-1", "owner@works.example")
  if (!paid.ok) throw new Error(`${version}: the payout wasn't recorded: ${JSON.stringify(paid)}`)

  // Payable, less half of a sale that was refunded after it was paid out.
  await send("harbor", purchase("pi_payable", "sarah", 30000, "2026-06-20"), "recorded")
  await send("harbor", purchase("pi_tom", "tomtom", 10000, "2026-06-21", "eur"), "recorded")
  await release.sweep(env, "2026-09-02T00:00:00.000Z")
  await send("harbor", refund("pi_paid", 30000, 15000, "2026-09-03"), "charge updated")

  // Still held.
  await send("harbor", purchase("pi_held", "sarah", 10000, "2026-08-20"), "recorded")
  await send("harbor", purchase("pi_disputed", "tomtom", 7000, "2026-08-21"), "recorded")
  await send("harbor", dispute("pi_disputed", 7000, "2026-08-25"), "charge updated")

  // What later releases added. Rows no sale makes are put in as their release would have.
  if (atLeast(version, "0.3.0"))
    raw.exec(`
      INSERT INTO grants (id_hash, partner_id, site, approved_at) VALUES ('g1', 1, 'https://partnerkit.net', '${joined}');
      INSERT INTO promotion_credits VALUES ('cadence', 'sub_cus_promo', 'sarah', 'SARAH20');
      INSERT INTO unrecorded VALUES ('pi_typo', 'harbor', 'unknown_code', 'sarha', '${joined}');
      INSERT INTO settings VALUES ('origin', '${ORIGIN}');`)
  if (atLeast(version, "0.4.0"))
    raw.exec(`INSERT INTO paypal_file_rows (currency, partner_id, paypal_email, amount_cents, made_at)
      VALUES ('usd', 1, 'sarah.pay@example.com', 4500, '2026-09-05T09:00:00.000Z')`)
  if (atLeast(version, "0.5.0")) {
    raw.exec(`
      INSERT INTO codes (code, partner_id, created_at, campaign) VALUES ('sarah-spring', 1, '${joined}', 'Spring');
      INSERT INTO clicks VALUES ('2026-08-20', 'sarah-spring', 'harbor', 12);`)
    await send("harbor", purchase("pi_spring", "sarah-spring", 10000, "2026-08-22"), "recorded")
  }
  if (atLeast(version, "0.6.0")) {
    raw.exec(`INSERT INTO partner_amounts VALUES (2, 'quill', 'usd', 2000, '${joined}')`)
    await send("quill", invoice("in_quill", "sarah", "cus_bob", 900, "2026-08-23", true), "recorded")
  }
  if (atLeast(version, "0.7.0"))
    raw.exec(`
      INSERT INTO agreements VALUES (1, 'v1', 'https://works.example/terms', 'sarah@example.com', '${joined}', 'portal');
      INSERT INTO notices (id, subject, body, created_at, created_by) VALUES ('n1', 'News', 'Hello', '${joined}', 'owner@works.example');
      INSERT INTO notice_recipients (notice_id, partner_id, state, email) VALUES ('n1', 1, 'sent', 'sarah@example.com');`)
  // As if the payout had been recorded with others, and its email had yet to go.
  if (atLeast(version, "0.9.0"))
    raw.exec(`
      INSERT INTO payout_batches VALUES ('b1', '2026-09-01T09:00:00.000Z');
      INSERT INTO payout_emails (payout_id, paypal, paypal_email) SELECT id, 1, 'sarah.pay@example.com' FROM payouts;`)
}
