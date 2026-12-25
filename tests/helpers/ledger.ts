import type { DatabaseSync } from "node:sqlite"
import type { Env, Product } from "../../src/env"
import { signPayload } from "../../src/stripe/signature"
import { handleWebhook } from "../../src/stripe/webhook"

type Raw = { raw: DatabaseSync }

/** An active partner owning `code`; returns its id. */
export function addPartner(
  db: Raw,
  code: string,
  email = "sarah@example.com",
  paypal: string | null = "sarah.pay@example.com",
) {
  const stamp = new Date().toISOString()
  db.raw
    .prepare("INSERT INTO partners (name, email, paypal_email, status, created_at) VALUES (?, ?, ?, 'active', ?)")
    .run("Sarah", email, paypal, stamp)
  const { id } = db.raw.prepare("SELECT id FROM partners WHERE email = ?").get(email) as { id: number }
  db.raw.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES (?, ?, ?)").run(code, id, stamp)
  return id
}

export const allRows = (db: Raw, table = "commissions") =>
  db.raw.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() as Record<string, any>[]

export const rowById = (db: Raw, id: string, table = "commissions") =>
  db.raw.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Record<string, any> | undefined

/** Posts a raw body straight to handleWebhook, signed with `secret` unless a header is given. */
export async function postRaw(
  env: Env,
  product: Product,
  payload: string,
  opts: { secret?: string; header?: string | null } = {},
) {
  const headers: Record<string, string> = {}
  if (opts.header !== undefined) {
    if (opts.header !== null) headers["Stripe-Signature"] = opts.header
  } else {
    const t = Math.floor(Date.now() / 1000)
    headers["Stripe-Signature"] = `t=${t},v1=${await signPayload(payload, opts.secret!, t)}`
  }
  const res = await handleWebhook(
    new Request(`https://partners.works.example/webhooks/${product}`, { method: "POST", body: payload, headers }),
    env,
    product,
  )
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}
