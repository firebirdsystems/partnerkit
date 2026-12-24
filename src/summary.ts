/**
 * The weekly summary to the owner (ADMIN_EMAIL), sent by the daily run: applications waiting,
 * payouts due, and sales that named a partner or product and weren't recorded. At most one a
 * week, and none when there is nothing to act on.
 */

import { minimumPayout } from "./commissions"
import { program } from "./config"
import { sendEmail, summaryEmail } from "./email"
import type { Env } from "./env"
import { day, money } from "./html"
import { DAY_MS, now } from "./time"

/** Sales not recorded are kept this long for the admin's page. */
export const UNRECORDED_DAYS = 90
/** Lines of each kind an email lists before it says how many more there are. */
const LISTED = 10

const setting = async (env: Env, name: string) =>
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
 * Remembers the address the admin is opened at, so an email the daily run sends can link to it: a
 * cron run has no request to take it from. Never throws.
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
 * What the summary hasn't told yet: each reason and code on the list with no row in unrecorded_told,
 * with how many sales it has refused and the latest of them. A subscription started from a mistyped
 * link is refused at every renewal, and on a Stripe account several products share each endpoint
 * refuses the sale, so what was told is kept by reason and code and not worked out from the rows.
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

const more = (lines: string[], total: number) =>
  total > lines.length ? [...lines, `and ${total - lines.length} more`] : lines

/**
 * Sends the summary if a week has passed since the last and there is something in it. Called by the
 * daily run, which must not fail over it: errors are logged. A summary that can't be sent is tried
 * again the next day.
 */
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

    const [{ results: pending }, { results: payable }, { results: untold }] = await Promise.all([
      db
        .prepare("SELECT name, created_at FROM partners WHERE status = 'pending' ORDER BY created_at")
        .all<{ name: string; created_at: string }>(),
      db
        .prepare(
          `SELECT partner_id, currency, SUM(amount_cents) AS cents FROM commissions WHERE state = 'payable'
           GROUP BY partner_id, currency`,
        )
        .all<{ partner_id: number; currency: string; cents: number }>(),
      // Standing things (applications, payouts) are repeated each week; these are told once.
      db.prepare(UNTOLD).all<Untold>(),
    ])

    const due = new Map<string, { partners: number; cents: number }>()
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
    if (!sections.length) return

    const origin = await setting(env, "origin")
    if (!(await sendEmail(env, summaryEmail(env.ADMIN_EMAIL, sections, origin && `${origin}/admin`)))) return
    await setSetting(env, "summary_sent", at)
    // Exactly what the email was built from: a reason first noted since then is told next time.
    if (untold.length)
      await db.batch(
        untold.map((u) =>
          db
            .prepare("INSERT INTO unrecorded_told (reason, code, told_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
            .bind(u.reason, u.code, at),
        ),
      )
  } catch (err) {
    console.error("[summary] failed:", (err as Error).message)
  }
}
