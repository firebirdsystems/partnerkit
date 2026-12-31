import { env, SELF } from "cloudflare:test"
import type { Env as WorkerEnv } from "../../src/env"
import { signPayload } from "../../src/stripe/signature"

export const ORIGIN = "https://partners.works.example"

/** The bindings as the Worker's own code types them. */
export const workerEnv = env as unknown as WorkerEnv

/** Sends a Stripe event through the Worker's fetch handler, signed with that product's secret. */
export async function deliver(product: "cadence" | "harbor", event: object) {
  const payload = JSON.stringify(event)
  const t = Math.floor(Date.now() / 1000)
  const secret = product === "cadence" ? env.STRIPE_WEBHOOK_SECRET_CADENCE : env.STRIPE_WEBHOOK_SECRET_HARBOR
  const res = await SELF.fetch(`${ORIGIN}/webhooks/${product}`, {
    method: "POST",
    body: payload,
    headers: { "Stripe-Signature": `t=${t},v1=${await signPayload(payload, secret, t)}` },
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

/** Empties the D1 that a file's tests share, children before parents. */
export async function resetDb() {
  const tables = [
    "events",
    "test_events",
    "test_runs",
    "heartbeats",
    "grants",
    "grant_requests",
    "feed_tokens",
    "sessions",
    "email_change_requests",
    "login_links",
    "partner_rates",
    "partner_amounts",
    "refund_failures",
    "charges",
    "paypal_file_rows",
    "payout_emails",
    "payout_batches",
    "commissions",
    "payouts",
    "clicks",
    "codes",
    "agreements",
    "notice_recipients",
    "notices",
    "partners",
  ]
  await env.DB.batch([
    // Adjustment rows reference their parent row, so they go first.
    env.DB.prepare("DELETE FROM commissions WHERE parent_id IS NOT NULL"),
    ...tables.map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  ])
}

/** Adds a partner holding a code (active by default) and returns its id. */
export async function addPartner(code: string, email = `${code}@example.com`, status = "active"): Promise<number> {
  const stamp = new Date().toISOString()
  const partner = await env.DB.prepare(
    "INSERT INTO partners (name, email, status, created_at) VALUES (?, ?, ?, ?) RETURNING id",
  )
    .bind(code[0].toUpperCase() + code.slice(1), email, status, stamp)
    .first<{ id: number }>()
  await env.DB.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES (?, ?, ?)")
    .bind(code, partner!.id, stamp)
    .run()
  return partner!.id
}

/** Inserts a commission row with defaults, so a test names only what it cares about. */
export async function insertCommission(row: Record<string, string | number | null> = {}) {
  const stamp = new Date().toISOString()
  const full: Record<string, string | number | null> = {
    id: "pi_1",
    product: "harbor",
    partner_id: 1,
    code: "sarah",
    plan: "License",
    payment_intent: null,
    basis_cents: 10000,
    rate_bps: 3000,
    currency: "usd",
    earned_cents: 3000,
    amount_cents: 3000,
    paid_at: stamp,
    window_at: stamp,
    payable_at: stamp,
    state: "held",
    created_at: stamp,
    updated_at: stamp,
    ...row,
  }
  const cols = Object.keys(full)
  await env.DB.prepare(`INSERT INTO commissions (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
    .bind(...Object.values(full))
    .run()
}

export const commission = (id: string) =>
  env.DB.prepare("SELECT * FROM commissions WHERE id = ?").bind(id).first<Record<string, any>>()

export const all = async <T = Record<string, any>>(sql: string, ...params: unknown[]) =>
  (
    await env.DB.prepare(sql)
      .bind(...params)
      .all<T>()
  ).results

export const isoIn = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString()
