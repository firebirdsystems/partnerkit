/**
 * Emails from the owner to every partner. A notice's recipients are stored when it is sent, and it
 * goes out a few at a time, so one that is interrupted carries on where it stopped.
 */

import { program } from "./config"
import type { D1Database } from "./d1"
import type { Link, Message } from "./email"
import { CLAIM_MS, DAILY_RUN_MS, type Outcome, REFUSED_SINCE, emailRun } from "./email-run"
import type { Env } from "./env"
import { DAY_MS, now } from "./time"

export const NOTICE_SUBJECT_MAX = 150
/** Longer could pass readForm's limit once encoded. */
export const NOTICE_BODY_MAX = 3000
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

interface Recipient {
  id: number
  name: string
  email: string
}

/**
 * Takes the next few recipients, so that no other run emails them. Checks who is eligible again in
 * the same transaction, as a run's earlier emails leave time for that to change.
 */
async function claim(db: D1Database, id: string, n: number) {
  const [, { results }] = await db.batch<Recipient>([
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

/** Records a claimed group. One handed back is skipped if the notice was stopped meanwhile. */
const record = (db: D1Database, id: string, outcomes: Outcome<Recipient>[]) =>
  db
    .prepare(
      `UPDATE notice_recipients SET state = CASE WHEN o.value ->> 'state' = 'waiting'
         AND EXISTS (SELECT 1 FROM notices WHERE id = ?1 AND stopped_at IS NOT NULL)
         THEN 'skipped' ELSE o.value ->> 'state' END, email = o.value ->> 'email' FROM json_each(?2) o
       WHERE notice_id = ?1 AND partner_id = o.value ->> 'id' AND notice_recipients.state = 'sending'`,
    )
    .bind(
      id,
      JSON.stringify(
        outcomes.map(({ item, state }) => ({ id: item.id, state, email: state === "waiting" ? null : item.email })),
      ),
    )
    .run()

/** Sends a notice to its next recipients. False if it stopped because nothing can be sent for now. */
export async function sendNotice(env: Env, id: string): Promise<boolean> {
  await tidy(env.DB!)
  return !(await sendWaiting(env, id)).refused
}

/**
 * Emails the next of those waiting. Each is tried once: a send that failed or was cut off
 * may still have arrived, so only the admin has it sent again. If nothing can be sent for now, the
 * run stops, the rest keep waiting, and it returns false.
 */
async function sendWaiting(env: Env, id: string, ms?: number) {
  const db = env.DB!
  const notice = await db
    .prepare(`SELECT subject, body FROM notices WHERE id = ?2 AND ${ABOUT_CURRENT}`)
    .bind(currentVersion(), id)
    .first<{ subject: string; body: string }>()
  if (!notice) return { tried: 0, refused: false }
  const queue = {
    claim: (n: number) => claim(db, id, n),
    message: (p: Recipient) => noticeEmail(p.email, p.name, notice.subject, notice.body, env.ADMIN_EMAIL),
    record: (outcomes: Outcome<Recipient>[]) => record(db, id, outcomes),
  }
  return emailRun(env, queue, ms)
}

/** A quota comes back within a day, so only a longer refusal is worth telling the owner about. */
const REFUSED_MS = 2 * DAY_MS

/** How many emails to partners wait to be sent. Takes the terms' current version as ?1. */
const WAITING = `((SELECT COUNT(*) FROM notice_recipients r JOIN notices n ON n.id = r.notice_id
    WHERE r.state = 'waiting' AND ${ABOUT_CURRENT})
  + (SELECT COUNT(*) FROM payout_emails WHERE state = 'waiting'))`

/** For the weekly email: since when partners' emails have been refused, and how many wait. Null if there is nothing to tell. */
export async function longRefusal(env: Env, at: string): Promise<{ since: string; waiting: number } | null> {
  const row = await env
    .DB!.prepare(`SELECT s.value AS since, ${WAITING} AS waiting FROM settings s WHERE s.name = ?2 AND s.value < ?3`)
    .bind(currentVersion(), REFUSED_SINCE, new Date(Date.parse(at) - REFUSED_MS).toISOString())
    .first<{ since: string; waiting: number }>()
  return row?.waiting ? row : null
}

/** Stops a notice. A run under way finishes the group it has claimed. */
export async function stopNotice(env: Env, id: string): Promise<void> {
  const db = env.DB!
  await db.batch([
    db.prepare("UPDATE notices SET stopped_at = ? WHERE id = ?").bind(now(), id),
    db.prepare("UPDATE notice_recipients SET state = 'skipped' WHERE notice_id = ? AND state = 'waiting'").bind(id),
    // Or, with nothing left waiting, a notice sent much later could be said to have been refused since then.
    db.prepare(`DELETE FROM settings WHERE name = ?2 AND ${WAITING} = 0`).bind(currentVersion(), REFUSED_SINCE),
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
 * one, as the sweep and the weekly email have already used some of the run's queries. Returns how many were tried, and logs its errors.
 */
export async function resumeNotices(env: Env): Promise<number> {
  try {
    if (!env.EMAIL || !env.EMAIL_FROM) return 0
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
    return notice ? (await sendWaiting(env, notice.id, DAILY_RUN_MS)).tried : 0
  } catch (err) {
    console.error("[notices] failed:", (err as Error).message)
    return 0
  }
}
