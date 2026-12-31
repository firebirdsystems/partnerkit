/** Reversed commissions, sales not recorded, and payouts by year. */

import type { CommissionRow } from "../commissions"
import { productName } from "../config"
import { csv, toSpreadsheetNumber } from "../csv"
import type { Env } from "../env"
import { day, esc, money, table } from "../html"
import { UNRECORDED_DAYS, type UnrecordedRow } from "../summary"
import { now } from "../time"
import { render } from "./layout"
import { NOTES } from "./partners"
import { commissionCells } from "./partners"

export async function reversedPage(env: Env, flash: string): Promise<Response> {
  const { results } = await env
    .DB!.prepare(
      `SELECT c.*, p.name FROM commissions c JOIN partners p ON p.id = c.partner_id
       WHERE c.state = 'reversed' OR c.parent_id IS NOT NULL ORDER BY c.updated_at DESC LIMIT 300`,
    )
    .all<CommissionRow & { name: string }>()
  const rows = results.map((c) => [
    `<a href="/admin/partners/${c.partner_id}">${esc(c.name)}</a>`,
    ...commissionCells(c),
    `<span class="muted">${esc(NOTES[c.reversed_reason ?? ""] ?? "")}</span>`,
  ])
  return render(
    "Reversed",
    `${flash}
<h1>Reversed and adjusted</h1>
<p class="muted">Refunds, disputes, self-referrals and sales outside the commission window, and the clawbacks on commissions already paid out.</p>
${table(["Partner", "Paid", "Product", "Plan", "Amount", "State", "Stripe id", "Customer", "Note"], rows, [4])}`,
  )
}

export async function unrecordedPage(env: Env): Promise<Response> {
  const { results } = await env
    .DB!.prepare("SELECT * FROM unrecorded ORDER BY seen_at DESC LIMIT 300")
    .all<UnrecordedRow>()
  const rows = results.map((u) => [
    esc(day(u.seen_at)),
    esc(productName(u.product)),
    `<code>${esc(u.sale)}</code>`,
    u.code ? `<code>${esc(u.code.toUpperCase())}</code>` : `<span class="muted">—</span>`,
    `<span style="white-space:normal">${esc(u.reason)}</span>`,
  ])
  return render(
    "Not recorded",
    `<h1>Sales not recorded</h1>
<p class="muted">Sales in the last ${UNRECORDED_DAYS} days that named a partner or a product and earned nobody a commission: a code no partner has,
a code an application that is still waiting asked for, a currency the product has no amount for, or a sale that didn't say which product it was for.
Fix the cause (add the code, approve the partner, add the amount and deploy, set the product on the sale in Stripe), then resend the sale's event from Stripe: it is recorded and leaves this list.
A sale with no code at all is not listed.</p>
${table(["Seen", "Product", "Stripe id", "Code", "Why"], rows)}`,
  )
}

interface YearRow {
  id: number
  name: string
  email: string
  paypal_email: string | null
  currency: string
  total: number
  n: number
}

/** The years with a payout, newest first, and the one to show: `asked` if it is valid, else the newest. */
async function payoutYear(env: Env, asked: string | null): Promise<{ years: string[]; year: string }> {
  const { results } = await env
    .DB!.prepare("SELECT DISTINCT substr(paid_at, 1, 4) AS year FROM payouts ORDER BY year DESC")
    .all<{ year: string }>()
  const years = results.map((r) => r.year)
  const year = asked && /^\d{4}$/.test(asked) ? asked : (years[0] ?? now().slice(0, 4))
  return { years, year }
}

/** What each partner was paid in a calendar year (UTC), by currency. */
async function paidInYear(env: Env, year: string): Promise<YearRow[]> {
  const { results } = await env
    .DB!.prepare(
      `SELECT p.id, p.name, p.email, p.paypal_email, o.currency, SUM(o.amount_cents) AS total, COUNT(*) AS n
       FROM payouts o JOIN partners p ON p.id = o.partner_id
       WHERE o.paid_at >= ?1 AND o.paid_at < ?2 GROUP BY p.id, o.currency ORDER BY p.name COLLATE NOCASE, p.id, o.currency`,
    )
    .bind(year, String(Number(year) + 1).padStart(4, "0"))
    .all<YearRow>()
  return results
}

export async function yearPage(env: Env, asked: string | null): Promise<Response> {
  const { years, year } = await payoutYear(env, asked)
  const paid = await paidInYear(env, year)
  const rows = paid.map((r) => [
    `<a href="/admin/partners/${r.id}">${esc(r.name)}</a>`,
    esc(r.email),
    esc(r.paypal_email ?? ""),
    String(r.n),
    money(r.total, r.currency),
  ])
  const others = years.filter((y) => y !== year).map((y) => `<a href="/admin/year?year=${y}">${y}</a>`)
  return render(
    `Paid in ${year}`,
    `<h1>Paid in ${esc(year)}</h1>
<p class="muted">What you recorded as paid to each partner in the calendar year, for your tax reporting. A payout counts in the year of its date in UTC.
The email addresses are the ones on file now.${others.length ? ` Other years: ${others.join(", ")}.` : ""}</p>
${table(["Partner", "Email", "PayPal", "Payouts", "Paid"], rows, [3, 4])}
${paid.length ? `<p><a href="/admin/year.csv?year=${esc(year)}">Download as a file</a></p>` : ""}`,
  )
}

export async function yearCsv(env: Env, asked: string | null): Promise<Response> {
  const { year } = await payoutYear(env, asked)
  return csv(
    `partners-paid-${year}.csv`,
    ["partner", "email", "paypal_email", "year", "currency", "payouts", "paid"],
    (await paidInYear(env, year)).map((r) => [
      r.name,
      r.email,
      r.paypal_email,
      Number(year),
      r.currency.toUpperCase(),
      r.n,
      toSpreadsheetNumber(r.total, r.currency),
    ]),
  )
}
