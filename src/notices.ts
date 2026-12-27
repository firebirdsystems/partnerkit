/**
 * Emails from the owner to every partner. A notice's recipients are stored when it is sent, and it
 * goes out a few at a time, so one that is interrupted carries on where it stopped.
 */

import { program } from "./config"
import type { D1Database } from "./d1"
import { type Link, type Message, trySend } from "./email"
import type { Env } from "./env"
import { DAY_MS, MINUTE_MS, now } from "./time"

export const NOTICE_SUBJECT_MAX = 150
/** Longer could pass readForm's limit once encoded. */
export const NOTICE_BODY_MAX = 3000
/**
 * Emails sent by one request or daily run. The Free plan allows 50 requests a run, and one that
 * Resend says to slow down for takes more than one.
 */
export const NOTICE_RUN = 20
/** How many are claimed, and then recorded, at a time. */
export const NOTICE_GROUP = 5
/**
 * A run starts no email after this long. A Worker gets 30 seconds once its visitor has gone, and
 * resend() can take 12 over one email.
 */
const RUN_MS = 15_000
/** A claim older than this was left by a run that was cut off. */
const CLAIM_MS = 15 * MINUTE_MS

/** Who a notice goes to: every active partner, or those who haven't accepted the current terms. */
export type Audience = "active" | "unaccepted"

const inAudience = (version: string) => `p.status = 'active' AND (${version} IS NULL OR NOT EXISTS
  (SELECT 1 FROM agreements a WHERE a.partner_id = p.id AND a.version = ${version}))`
const versionFor = (audience: Audience) => (audience === "unaccepted" ? program().agreement!.version : null)

/**
 * SQL that is true unless the notice is about terms that aren't the deployed ones. Such a notice
 * waits, and isn't stopped, as the deploy may be rolled back or repeated.
 */
const ABOUT_CURRENT = "(unaccepted_version IS NULL OR unaccepted_version = ?1)"
const currentVersion = () => program().agreement?.version ?? null
/** The same for a notice's unaccepted_version, the other way round. */
export const isHeld = (version: string | null) => version !== null && version !== currentVersion()

export async function audienceSize(env: Env, audience: Audience): Promise<number> {
  const row = await env
    .DB!.prepare(`SELECT COUNT(*) AS n FROM partners p WHERE ${inAudience("?1")}`)
    .bind(versionFor(audience))
    .first<{ n: number }>()
  return row?.n ?? 0
}

/** The email one partner gets. A line that is only an https address becomes a link. */
export function noticeEmail(to: string, name: string, subject: string, body: string, replyTo?: string): Message {
  const paragraphs: (string | Link)[] = []
  for (const block of body.split(/\n{2,}/)) {
    let text: string[] = []
    const flush = () => {
      if (text.length) paragraphs.push(text.join("\n"))
      text = []
    }
    for (const line of block.split("\n")) {
      if (/^https:\/\/\S+$/.test(line.trim()) && URL.canParse(line.trim())) {
        flush()
        paragraphs.push({ url: line.trim(), label: "Open the page" })
      } else text.push(line)
    }
    flush()
  }
  return {
    to,
    subject,
    paragraphs: [`Hi ${name},`, ...paragraphs, `You're getting this because you're a partner of ${program().company}.`],
    replyTo,
  }
}

/** Stores a notice and its recipients. Does nothing if this id is already stored. */
export async function createNotice(
  env: Env,
  notice: { id: string; subject: string; body: string; audience: Audience; admin: string },
): Promise<void> {
  const db = env.DB!
  const { id, subject, body, audience, admin } = notice
  const version = versionFor(audience)
  await db.batch([
    db
      .prepare(
        `INSERT INTO notices (id, subject, body, unaccepted_version, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
      )
      .bind(id, subject, body, version, now(), admin),
    // Only for the notice just stored. A repeat adds no one, even to a notice that had no one to go to.
    db
      .prepare(
        `INSERT INTO notice_recipients (notice_id, partner_id)
         SELECT ?2, p.id FROM partners p
         WHERE changes() > 0 AND NOT EXISTS (SELECT 1 FROM notice_recipients WHERE notice_id = ?2)
           AND ${inAudience("?1")}`,
      )
      .bind(version, id),
  ])
}

/** Marks failed what runs that were cut off had claimed. */
export const failCutOff = (db: D1Database) =>
  db
    .prepare("UPDATE notice_recipients SET state = 'failed' WHERE state = 'sending' AND tried_at < ?")
    .bind(new Date(Date.now() - CLAIM_MS).toISOString())

/** Skips, in every notice, those waiting who should no longer be emailed. */
const skipIneligible = (db: D1Database) =>
  db.prepare(
    `UPDATE notice_recipients SET state = 'skipped' WHERE state = 'waiting' AND NOT EXISTS (
       SELECT 1 FROM notices n, partners p WHERE n.id = notice_recipients.notice_id
         AND p.id = notice_recipients.partner_id AND n.stopped_at IS NULL AND ${inAudience("n.unaccepted_version")})`,
  )

/**
 * Leaves waiting only those who should still be emailed. Covers every notice at once, so that a
 * daily run takes the same few queries however many are unfinished.
 */
const tidy = (db: D1Database) => db.batch([failCutOff(db), skipIneligible(db)])

/**
 * Takes the next few recipients, so that no other run emails them. Checks who is eligible again in
 * the same transaction, as a run's earlier emails leave time for that to change.
 */
async function claim(db: D1Database, id: string, n: number) {
  const [, { results }] = await db.batch<{ id: number; name: string; email: string }>([
    skipIneligible(db),
    db
      .prepare(
        `UPDATE notice_recipients SET state = 'sending', tried_at = ?2
         WHERE notice_id = ?1 AND state = 'waiting' AND partner_id IN (SELECT partner_id FROM notice_recipients
           WHERE notice_id = ?1 AND state = 'waiting' ORDER BY partner_id LIMIT ?3)
         RETURNING partner_id AS id, (SELECT name FROM partners WHERE id = partner_id) AS name,
           (SELECT email FROM partners WHERE id = partner_id) AS email`,
      )
      .bind(id, now(), n),
  ])
  return results.sort((a, b) => a.id - b.id)
}

interface Outcome {
  id: number
  /** 'waiting' hands back one that wasn't tried. */
  state: "sent" | "failed" | "waiting"
  email: string | null
}

/** Records a claimed group. One handed back is skipped if the notice was stopped meanwhile. */
async function record(db: D1Database, id: string, outcomes: Outcome[]): Promise<void> {
  const update = db
    .prepare(
      `UPDATE notice_recipients SET state = CASE WHEN o.value ->> 'state' = 'waiting'
         AND EXISTS (SELECT 1 FROM notices WHERE id = ?1 AND stopped_at IS NOT NULL)
         THEN 'skipped' ELSE o.value ->> 'state' END, email = o.value ->> 'email' FROM json_each(?2) o
       WHERE notice_id = ?1 AND partner_id = o.value ->> 'id' AND notice_recipients.state = 'sending'`,
    )
    .bind(id, JSON.stringify(outcomes))
  // The emails have gone. If this were lost, they would be listed as failed.
  for (let tries = 3; ; tries--) {
    try {
      await update.run()
      return
    } catch (err) {
      if (tries === 1) throw err
    }
  }
}

/** Sends a notice to its next recipients. False if it stopped because nothing can be sent for now. */
export async function sendNotice(env: Env, id: string): Promise<boolean> {
  await tidy(env.DB!)
  return sendWaiting(env, id)
}

/** The setting that holds when the email service began to refuse every email to partners. */
const REFUSED_SINCE = "notices_refused_since"
/** A quota comes back within a day, so only a longer refusal is worth telling the owner about. */
const REFUSED_MS = 2 * DAY_MS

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

/** For the weekly email: since when partners' emails have been refused, and how many wait. Null if there is nothing to tell. */
export async function longRefusal(env: Env, at: string): Promise<{ since: string; waiting: number } | null> {
  const row = await env
    .DB!.prepare(
      `SELECT s.value AS since, (SELECT COUNT(*) FROM notice_recipients r JOIN notices n ON n.id = r.notice_id
         WHERE r.state = 'waiting' AND ${ABOUT_CURRENT}) AS waiting
       FROM settings s WHERE s.name = ?2 AND s.value < ?3`,
    )
    .bind(currentVersion(), REFUSED_SINCE, new Date(Date.parse(at) - REFUSED_MS).toISOString())
    .first<{ since: string; waiting: number }>()
  return row?.waiting ? row : null
}

/**
 * Emails up to NOTICE_RUN of those waiting. Each is tried once: a send that failed or was cut off
 * may still have arrived, so only the admin has it sent again. If nothing can be sent for now, the
 * run stops, the rest keep waiting, and it returns false.
 */
async function sendWaiting(env: Env, id: string): Promise<boolean> {
  const db = env.DB!
  const until = Date.now() + RUN_MS
  const notice = await db
    .prepare(`SELECT subject, body FROM notices WHERE id = ?2 AND ${ABOUT_CURRENT}`)
    .bind(currentVersion(), id)
    .first<{ subject: string; body: string }>()
  if (!notice) return true
  let tried = 0
  let accepted = false
  let refused = false
  while (!refused && tried < NOTICE_RUN && Date.now() < until) {
    const group = await claim(db, id, Math.min(NOTICE_GROUP, NOTICE_RUN - tried))
    if (!group.length) break
    const outcomes: Outcome[] = []
    // One at a time: email services limit how fast they take messages.
    for (const p of group) {
      if (Date.now() >= until) break
      const state = await trySend(env, noticeEmail(p.email, p.name, notice.subject, notice.body, env.ADMIN_EMAIL))
      if (state === "not_offered") {
        refused = true
        break
      }
      if (state === "sent") accepted = true
      outcomes.push({ id: p.id, state, email: p.email })
    }
    const untried = group.slice(outcomes.length)
    tried += outcomes.length
    await record(db, id, [...outcomes, ...untried.map((p): Outcome => ({ id: p.id, state: "waiting", email: null }))])
  }
  await noteService(db, { accepted, refused })
  return !refused
}

/** Stops a notice. A run under way finishes the group it has claimed. */
export async function stopNotice(env: Env, id: string): Promise<void> {
  const db = env.DB!
  await db.batch([
    db.prepare("UPDATE notices SET stopped_at = ? WHERE id = ?").bind(now(), id),
    db.prepare("UPDATE notice_recipients SET state = 'skipped' WHERE notice_id = ? AND state = 'waiting'").bind(id),
    // Or a notice sent much later could be said to have been refused since then.
    db.prepare("DELETE FROM settings WHERE name = ?").bind(REFUSED_SINCE),
  ])
}

/**
 * Puts a notice's failed recipients back in line, and only those if it was stopped. Returns false,
 * and does nothing, while a run is under way: that run has to see that the notice was stopped.
 */
export async function retryFailed(env: Env, id: string): Promise<boolean> {
  const db = env.DB!
  const idle = "NOT EXISTS (SELECT 1 FROM notice_recipients WHERE notice_id = ?1 AND state = 'sending')"
  const [, { meta }] = await db.batch([
    failCutOff(db),
    db.prepare(`UPDATE notices SET stopped_at = NULL WHERE id = ?1 AND ${idle}`).bind(id),
    db
      .prepare(
        `UPDATE notice_recipients SET state = 'waiting', told = 0 WHERE notice_id = ?1 AND state = 'failed' AND ${idle}`,
      )
      .bind(id),
  ])
  return meta.changes > 0
}

/**
 * Called by the daily run: carries on with the oldest notice that has someone left to email. Only
 * one, as the sweep and the weekly email have already used some of the run's queries. Logs its errors.
 */
export async function resumeNotices(env: Env): Promise<void> {
  try {
    if (!env.EMAIL || !env.EMAIL_FROM) return
    const db = env.DB!
    await tidy(db)
    const notice = await db
      .prepare(
        `SELECT n.id FROM notices n
         WHERE ${ABOUT_CURRENT}
           AND EXISTS (SELECT 1 FROM notice_recipients r WHERE r.notice_id = n.id AND r.state = 'waiting')
         ORDER BY n.created_at, n.id LIMIT 1`,
      )
      .bind(currentVersion())
      .first<{ id: string }>()
    if (notice) await sendWaiting(env, notice.id)
  } catch (err) {
    console.error("[notices] failed:", (err as Error).message)
  }
}
