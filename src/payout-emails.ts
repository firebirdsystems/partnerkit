/**
 * The emails for payouts recorded several at a time. Each waits in payout_emails until it is sent, a
 * few to a run, so that none is lost if a run is cut off.
 */

import { canSend, payoutEmail } from "./email"
import { CLAIM_MS, DAILY_RUN_MS, type Outcome, emailRun } from "./email-run"
import type { Env } from "./env"
import { money } from "./html"
import { setting } from "./summary"
import { now } from "./time"

interface Waiting {
  id: string
  paypal: number
  paypal_email: string | null
  amount_cents: number
  currency: string
  paypal_ref: string
  name: string
  email: string
  status: string
}

/** Takes the next few, so that no other run sends them. One statement, so none is taken and not returned. */
async function claim(env: Env, n: number): Promise<Waiting[]> {
  const { results } = await env
    .DB!.prepare(
      `UPDATE payout_emails SET state = 'sending', tried_at = ?1 WHERE state = 'waiting' AND payout_id IN
         (SELECT payout_id FROM payout_emails WHERE state = 'waiting' ORDER BY rowid LIMIT ?2)
       RETURNING payout_id AS id, paypal, paypal_email,
         (SELECT json_object('amount_cents', po.amount_cents, 'currency', po.currency, 'paypal_ref', po.paypal_ref,
             'name', p.name, 'email', p.email, 'status', p.status)
           FROM payouts po JOIN partners p ON p.id = po.partner_id WHERE po.id = payout_id) AS details`,
    )
    .bind(now(), n)
    .all<Pick<Waiting, "id" | "paypal" | "paypal_email"> & { details: string }>()
  return results.map(({ details, ...row }) => ({ ...row, ...(JSON.parse(details) as Omit<Waiting, keyof typeof row>) }))
}

/** Marks failed what runs that were cut off had claimed. */
const failCutOff = (env: Env) =>
  env
    .DB!.prepare("UPDATE payout_emails SET state = 'failed' WHERE state = 'sending' AND tried_at < ?")
    .bind(new Date(Date.now() - CLAIM_MS).toISOString())
    .run()

/** Sends the next of those waiting, and returns how many were tried. */
export async function sendPayoutEmails(env: Env, ms?: number): Promise<number> {
  if (!canSend(env)) return 0
  await failCutOff(env)
  const origin = await setting(env, "origin")
  const queue = {
    claim: (n: number) => claim(env, n),
    message: (w: Waiting) =>
      payoutEmail(
        w.email,
        w.name,
        {
          amount: money(w.amount_cents, w.currency),
          paypalRef: w.paypal_ref,
          paypalEmail: w.paypal ? (w.paypal_email ?? "") : null,
        },
        origin && w.status === "active" ? `${origin}/portal/payouts` : null,
        env.ADMIN_EMAIL,
      ),
    record: (outcomes: Outcome<Waiting>[]) => record(env, outcomes),
  }
  return (await emailRun(env, queue, ms)).tried
}

/** One that was sent has nothing left to keep. */
async function record(env: Env, outcomes: Outcome<Waiting>[]): Promise<void> {
  const db = env.DB!
  const done = JSON.stringify(outcomes.map(({ item, state }) => ({ id: item.id, state })))
  await db.batch([
    db
      .prepare(
        `DELETE FROM payout_emails WHERE payout_id IN (SELECT value ->> 'id' FROM json_each(?) WHERE value ->> 'state' = 'sent')`,
      )
      .bind(done),
    db
      .prepare(
        `UPDATE payout_emails SET state = o.value ->> 'state' FROM json_each(?) o
         WHERE payout_id = o.value ->> 'id' AND payout_emails.state = 'sending'`,
      )
      .bind(done),
  ])
}

/** For the daily run. Returns how many were tried, and logs its errors. */
export async function resumePayoutEmails(env: Env): Promise<number> {
  try {
    return await sendPayoutEmails(env, DAILY_RUN_MS)
  } catch (err) {
    console.error("[payout emails] failed:", (err as Error).message)
    return 0
  }
}

/** How many wait to be sent, and the partners whose email failed. */
export async function unsentPayoutEmails(env: Env): Promise<{ waiting: number; failed: string[] }> {
  await failCutOff(env)
  const { results } = await env
    .DB!.prepare(
      `SELECT e.state, p.name FROM payout_emails e JOIN payouts po ON po.id = e.payout_id
       JOIN partners p ON p.id = po.partner_id ORDER BY p.name, e.rowid`,
    )
    .all<{ state: string; name: string }>()
  const failed = results.filter((r) => r.state === "failed").map((r) => r.name)
  return { waiting: results.length - failed.length, failed }
}

/** Puts the failed ones back in line. */
export const retryPayoutEmails = (env: Env) =>
  env.DB!.prepare("UPDATE payout_emails SET state = 'waiting' WHERE state = 'failed'").run()

/** Gives up on the failed ones. */
export const dropPayoutEmails = (env: Env) => env.DB!.prepare("DELETE FROM payout_emails WHERE state = 'failed'").run()
