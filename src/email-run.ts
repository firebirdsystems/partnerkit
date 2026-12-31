/** Sends emails to partners a few at a time, for a notice (notices.ts) or recorded payouts (payout-emails.ts). */

import { program } from "./config"
import type { D1Database } from "./d1"
import { type Message, trySend } from "./email"
import type { Env } from "./env"
import { MINUTE_MS, now } from "./time"

/**
 * Emails sent by one request or daily run, unless the config's emailsPerRun says. The Free plan allows
 * 50 requests a run, and one that Resend says to slow down for takes more than one.
 */
export const EMAIL_RUN = 20
export const emailsPerRun = () => program().emailsPerRun ?? EMAIL_RUN
/** How many are claimed, and then recorded, at a time. */
export const EMAIL_GROUP = 5
/**
 * A run starts no email after this long. A Worker gets 30 seconds once its visitor has gone, and
 * resend() can take 12 over one email.
 */
const RUN_MS = 15_000
/** The same for the daily run, which gets 15 minutes. */
export const DAILY_RUN_MS = 10 * MINUTE_MS
/** A claim older than this was left by a run that was cut off. */
export const CLAIM_MS = 15 * MINUTE_MS

/** The setting that holds when the email service began to refuse every email to partners. */
export const REFUSED_SINCE = "notices_refused_since"
/** Keeps REFUSED_SINCE: the time of the first refusal since an email was last accepted. */
async function noteService(db: D1Database, run: { accepted: boolean; refused: boolean }): Promise<void> {
  const notes = [
    ...(run.accepted ? [db.prepare("DELETE FROM settings WHERE name = ?").bind(REFUSED_SINCE)] : []),
    ...(run.refused
      ? [
          db
            .prepare("INSERT INTO settings (name, value) VALUES (?, ?) ON CONFLICT DO NOTHING")
            .bind(REFUSED_SINCE, now()),
        ]
      : []),
  ]
  if (notes.length) await db.batch(notes)
}

export interface Outcome<T> {
  item: T
  /** 'waiting' hands back one that wasn't tried. */
  state: "sent" | "failed" | "waiting"
}

interface Queue<T> {
  /** Takes up to n of those waiting, so that no other run sends them. */
  claim: (n: number) => Promise<T[]>
  message: (item: T) => Message
  record: (outcomes: Outcome<T>[]) => Promise<unknown>
}

/**
 * Sends up to emailsPerRun of those waiting, in `ms` at most. Each is tried once: a send that failed or was cut off may
 * still have arrived, so only the admin has it sent again. `refused` is when nothing can be sent for
 * now: the run stops, and the rest keep waiting.
 */
export async function emailRun<T>(
  env: Env,
  queue: Queue<T>,
  ms = RUN_MS,
): Promise<{ tried: number; refused: boolean }> {
  const until = Date.now() + ms
  const most = emailsPerRun()
  let tried = 0
  let accepted = false
  let refused = false
  while (!refused && tried < most && Date.now() < until) {
    const group = await queue.claim(Math.min(EMAIL_GROUP, most - tried))
    if (!group.length) break
    const outcomes: Outcome<T>[] = []
    // One at a time: email services limit how fast they take messages.
    for (const item of group) {
      if (Date.now() >= until) break
      const state = await trySend(env, queue.message(item))
      if (state === "not_offered") {
        refused = true
        break
      }
      if (state === "sent") accepted = true
      outcomes.push({ item, state })
    }
    tried += outcomes.length
    const untried = group.slice(outcomes.length)
    await recordSurely(() =>
      queue.record([...outcomes, ...untried.map((item): Outcome<T> => ({ item, state: "waiting" }))]),
    )
  }
  await noteService(env.DB!, { accepted, refused })
  return { tried, refused }
}

/** The emails have gone. If their record were lost, they would be listed as failed. */
async function recordSurely(record: () => Promise<unknown>): Promise<void> {
  for (let tries = 3; ; tries--) {
    try {
      await record()
      return
    } catch (err) {
      if (tries === 1) throw err
    }
  }
}
