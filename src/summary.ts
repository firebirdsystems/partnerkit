/**
 * The weekly email to the owner (ADMIN_EMAIL): applications waiting, payouts due and sales not
 * recorded. Skipped when there is nothing to act on.
 */

import { isFinalBalance, minimumPayout } from "./commissions"
import { program } from "./config"
import { sendEmail, summaryEmail } from "./email"
import type { Env } from "./env"
import { day, money } from "./html"
import { longRefusal } from "./notices"
import { paypalHeldUntil } from "./partner-fields"
import { DAY_MS, now } from "./time"

/** Sales not recorded are kept this long for the admin's page. */
export const UNRECORDED_DAYS = 90
/** Lines of each kind an email lists before it says how many more there are. */
const LISTED = 10

export const setting = async (env: Env, name: string) =>
  (await env.DB!.prepare("SELECT value FROM settings WHERE name = ?").bind(name).first<{ value: string }>())?.value ??
  null

const setSetting = (env: Env, name: string, value: string) =>
  env
    .DB!.prepare(
      "INSERT INTO settings (name, value) VALUES (?1, ?2) ON CONFLICT (name) DO UPDATE SET value = excluded.value WHERE value <> excluded.value",
    )
    .bind(name, value)
    .run()

/**
 * Remembers the admin's address for links in emails, since a cron run has no request to take it
 * from. Never throws.
 */
export async function rememberOrigin(env: Env, origin: string): Promise<void> {
  try {
    await setSetting(env, "origin", origin)
  } catch (err) {
    console.error("[summary] the admin's address was not stored:", (err as Error).message)
  }
}

export interface UnrecordedRow {
  product: string
  sale: string
  reason: string
  code: string | null
  seen_at: string
}

/**
 * Reasons and codes the owner hasn't been told about, with a count and the latest sale. Tracked by
 * reason and code because one mistyped link is refused again at every renewal.
 */
const UNTOLD = `SELECT u.reason, COALESCE(u.code, '') AS code, COUNT(*) AS sales, MAX(u.seen_at) AS seen_at
  FROM unrecorded u
  WHERE NOT EXISTS (SELECT 1 FROM unrecorded_told t WHERE t.reason = u.reason AND t.code = COALESCE(u.code, ''))
  GROUP BY u.reason, COALESCE(u.code, '') ORDER BY seen_at DESC LIMIT 200`

interface Untold {
  reason: string
  code: string
  sales: number
  seen_at: string
}

const untoldLine = (u: Untold) =>
  `${u.sales} sale${u.sales === 1 ? "" : "s"}, the latest on ${day(u.seen_at)}: ${u.reason}${u.code ? ` (code ${u.code.toUpperCase()})` : ""}`

interface Payable {
  partner_id: number
  partner: string
  paypal_email: string | null
  paypal_changed_at: string | null
  currency: string
  cents: number
  changed_at: string
  /** 1 if it is the last balance of a partner who has left. */
  final: number
  /** 1 if a payment to them in a PayPal file is still to be recorded. */
  in_file: number
}

/** A last balance under the minimum that can be paid now, or could with a PayPal email. */
const isLastBalance = (p: Payable, at: string) =>
  !!p.final &&
  p.cents > 0 &&
  p.cents < minimumPayout(p.currency) &&
  !p.in_file &&
  !paypalHeldUntil(p.paypal_changed_at, Date.parse(at))

/** Changes when the balance does, or once there is an address to pay, so that it is told again. */
const balanceKey = (p: Payable) =>
  `${p.partner_id} ${p.currency} ${p.cents} ${p.changed_at}${p.paypal_email ? "" : " no address"}`

const balanceLine = (p: Payable) =>
  `- ${money(p.cents, p.currency)} to ${p.partner}${p.paypal_email ? "" : " (no PayPal email yet)"}`

interface FailedEmail {
  notice_id: string
  partner_id: number
  subject: string
}

/** A line for each notice, with how many partners it failed for. */
function failedLines(failed: FailedEmail[]): string[] {
  const notices = new Map<string, { subject: string; partners: number }>()
  for (const { notice_id, subject } of failed)
    notices.set(notice_id, { subject, partners: (notices.get(notice_id)?.partners ?? 0) + 1 })
  return [...notices.values()].map((n) => `- "${n.subject}", to ${n.partners} partner${n.partners === 1 ? "" : "s"}`)
}

const more = (lines: string[], total: number) =>
  total > lines.length ? [...lines, `and ${total - lines.length} more`] : lines

/** Called by the daily run. Logs its errors. If sending fails, it tries again the next day. */
export async function sendSummary(env: Env, at = now()): Promise<void> {
  try {
    const db = env.DB!
    await db.batch([
      db
        .prepare("DELETE FROM unrecorded WHERE seen_at < ?")
        .bind(new Date(Date.parse(at) - UNRECORDED_DAYS * DAY_MS).toISOString()),
      // A reason with no sale left on the list is forgotten, so that it is told if it comes back.
      db.prepare(
        `DELETE FROM unrecorded_told WHERE NOT EXISTS (
           SELECT 1 FROM unrecorded u WHERE u.reason = unrecorded_told.reason AND COALESCE(u.code, '') = unrecorded_told.code)`,
      ),
    ])
    if (program().weeklySummary === false || !env.ADMIN_EMAIL || !env.EMAIL || !env.EMAIL_FROM) return
    const last = await setting(env, "summary_sent")
    if (last && Date.parse(at) - Date.parse(last) < 7 * DAY_MS - DAY_MS / 2) return

    const [{ results: pending }, { results: payable }, { results: untold }, { results: unsent }, refusal] =
      await Promise.all([
        db
          .prepare("SELECT name, created_at FROM partners WHERE status = 'pending' ORDER BY created_at")
          .all<{ name: string; created_at: string }>(),
        db
          .prepare(
            `SELECT c.partner_id, c.currency, p.name AS partner, p.paypal_email, p.paypal_changed_at,
             SUM(c.amount_cents) AS cents, MAX(c.updated_at) AS changed_at, ${isFinalBalance("c.partner_id", "c.currency")} AS final,
             EXISTS (SELECT 1 FROM paypal_file_rows f
               WHERE f.partner_id = c.partner_id AND f.currency = c.currency AND f.payout_id IS NULL) AS in_file
           FROM commissions c JOIN partners p ON p.id = c.partner_id WHERE c.state = 'payable'
           GROUP BY c.partner_id, c.currency`,
          )
          .all<Payable>(),
        // Standing things (applications, payouts) are repeated each week; these are told once.
        db.prepare(UNTOLD).all<Untold>(),
        db
          .prepare(
            `SELECT r.notice_id, r.partner_id, n.subject FROM notice_recipients r JOIN notices n ON n.id = r.notice_id
           WHERE r.state = 'failed' AND r.told = 0 ORDER BY n.created_at, n.id`,
          )
          .all<FailedEmail>(),
        longRefusal(env, at),
      ])

    const due = new Map<string, { partners: number; cents: number }>()
    // Told once: the owner may not mean to pay it.
    const finals = payable.filter((p) => isLastBalance(p, at))
    const toldFinals = new Set((await setting(env, "last_balances_told"))?.split("\n"))
    const newFinals = finals.filter((p) => !toldFinals.has(balanceKey(p)))
    for (const p of payable) {
      if (p.cents < minimumPayout(p.currency)) continue
      const sum = due.get(p.currency) ?? { partners: 0, cents: 0 }
      due.set(p.currency, { partners: sum.partners + 1, cents: sum.cents + p.cents })
    }

    const sections: string[] = []
    if (pending.length)
      sections.push(
        [
          `${pending.length} application${pending.length === 1 ? "" : "s"} waiting:`,
          ...more(
            pending.slice(0, LISTED).map((p) => `- ${p.name}, applied ${day(p.created_at)}`),
            pending.length,
          ),
        ].join("\n"),
      )
    if (due.size)
      sections.push(
        [
          "Payouts due:",
          ...[...due].map(
            ([currency, d]) => `- ${money(d.cents, currency)} to ${d.partners} partner${d.partners === 1 ? "" : "s"}`,
          ),
        ].join("\n"),
      )
    if (newFinals.length)
      sections.push(
        [
          "Partners who have left, with a last balance you can pay though it is under the minimum:",
          ...more(newFinals.slice(0, LISTED).map(balanceLine), newFinals.length),
        ].join("\n"),
      )
    if (untold.length)
      sections.push(
        [
          "Sales that named a partner or a product and were not recorded:",
          ...more(
            untold.slice(0, LISTED).map((u) => `- ${untoldLine(u)}`),
            untold.length,
          ),
          "The admin's Not recorded page lists every such sale. Once the cause is fixed, resending a sale's event from Stripe records it.",
        ].join("\n"),
      )
    if (unsent.length) {
      const lines = failedLines(unsent)
      sections.push(
        [
          "Emails to partners that failed, though a few may have arrived:",
          ...more(lines.slice(0, LISTED), lines.length),
          "The admin's Email partners page lists them, to try again.",
        ].join("\n"),
      )
    }
    if (refusal)
      sections.push(
        `Since ${day(refusal.since)}, the email service has refused your emails to partners, and ${refusal.waiting} are waiting. The daily run keeps trying. The Worker's logs give the reason.`,
      )
    if (!sections.length) return

    const origin = await setting(env, "origin")
    if (!(await sendEmail(env, summaryEmail(env.ADMIN_EMAIL, sections, origin && `${origin}/admin`)))) return
    await setSetting(env, "summary_sent", at)
    if (newFinals.length) await setSetting(env, "last_balances_told", finals.map(balanceKey).join("\n"))
    if (unsent.length)
      await db
        .prepare(
          `UPDATE notice_recipients SET told = 1 WHERE state = 'failed'
             AND (notice_id, partner_id) IN (SELECT value ->> 'notice_id', value ->> 'partner_id' FROM json_each(?))`,
        )
        .bind(JSON.stringify(unsent.map(({ notice_id, partner_id }) => ({ notice_id, partner_id }))))
        .run()
    // Exactly what the email was built from: a reason first noted since then is told next time.
    if (untold.length)
      await db
        .prepare(
          `INSERT INTO unrecorded_told (reason, code, told_at)
           SELECT value ->> 'reason', value ->> 'code', ?2 FROM json_each(?1) WHERE true ON CONFLICT DO NOTHING`,
        )
        .bind(JSON.stringify(untold.map(({ reason, code }) => ({ reason, code }))), at)
        .run()
  } catch (err) {
    console.error("[summary] failed:", (err as Error).message)
  }
}
