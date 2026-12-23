/**
 * What the program has paid out in all, for the public to see. Off unless the
 * config sets showTotals. The figures must not give away what any one partner
 * was paid, and anyone can compare them from one month to the next. So:
 *
 *   - payouts are added in batches of whole months, each currency on its own,
 *     and a batch waits until it holds payouts to MIN_PARTNERS partners
 *   - a month counts only from a day after it ends (see SETTLE_MS)
 *   - amounts are rounded down to two figures: 12,840 is "at least 12,000"
 */

import { program } from "./config"
import type { D1Database } from "./d1"
import type { Env } from "./env"
import { currencyDigits } from "./money"
import { monthStart } from "./partner-data"
import { DAY_MS, now } from "./time"

export const MIN_PARTNERS = 5

/**
 * A payout is stamped before it is written, so one from the last moments of a
 * month can land just after it. If the month were already published, that one
 * payout would show as the difference. By a day later, every write is in.
 */
const SETTLE_MS = DAY_MS

export interface Totals {
  /** The end of the newest batch. Payouts still waiting for one may be older. */
  as_of: string
  partners_paid: number
  paid_out: { currency: string; at_least: number }[]
}

/** 1284050 usd → 1200000: whole units of the currency, down to their first two figures. */
export function roundDown(cents: number, currency: string): number {
  const unit = 10 ** currencyDigits(currency)
  const units = Math.floor(cents / unit)
  const step = 10 ** Math.max(0, String(units).length - 2)
  return Math.floor(units / step) * step * unit
}

interface MonthPaid {
  currency: string
  /** "2026-05" */
  month: string
  partner_id: number
  cents: number
}

/** Adds up the batches that are full. Rows are in month order. */
function batched(rows: MonthPaid[]): Totals | null {
  const paid = new Set<number>()
  const amounts = new Map<string, number>()
  let last = ""
  for (const currency of new Set(rows.map((r) => r.currency))) {
    const own = rows.filter((r) => r.currency === currency)
    let partners = new Set<number>()
    let cents = 0
    own.forEach((r, i) => {
      partners.add(r.partner_id)
      cents += r.cents
      if (own[i + 1]?.month === r.month || partners.size < MIN_PARTNERS) return
      for (const p of partners) paid.add(p)
      amounts.set(currency, (amounts.get(currency) ?? 0) + cents)
      if (r.month > last) last = r.month
      partners = new Set()
      cents = 0
    })
  }
  if (!last) return null
  const [year, month] = last.split("-").map(Number) as [number, number]
  return {
    as_of: new Date(Date.UTC(year, month, 1)).toISOString(),
    partners_paid: paid.size,
    paid_out: [...amounts]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([currency, cents]) => ({ currency, at_least: roundDown(cents, currency) })),
  }
}

// Payouts in a settled month don't change, so each Worker instance reads them once a month.
const known = new WeakMap<D1Database, { month: string; totals: Totals | null }>()

/** Null when the config doesn't show them, there is too little to show, or the database can't be read. */
export async function publicTotals(env: Env): Promise<Totals | null> {
  if (!program().showTotals || !env.DB) return null
  const month = monthStart(new Date(Date.parse(now()) - SETTLE_MS))
  const seen = known.get(env.DB)
  if (seen?.month === month) return seen.totals
  try {
    const { results } = await env.DB.prepare(
      `SELECT currency, substr(paid_at, 1, 7) AS month, partner_id, SUM(amount_cents) AS cents
       FROM payouts WHERE paid_at < ? GROUP BY 1, 2, 3 ORDER BY 2`,
    )
      .bind(month)
      .all<MonthPaid>()
    const totals = batched(results)
    known.set(env.DB, { month, totals })
    return totals
  } catch (err) {
    // The pages that show the totals are worth serving without them.
    console.error("[totals] failed:", (err as Error).message)
    return null
  }
}
