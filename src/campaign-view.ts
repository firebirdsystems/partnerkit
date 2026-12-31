/** Results by campaign as a table, for the portal and the admin. */

import type { CampaignStat } from "./campaigns"
import { productName } from "./config"
import { esc, money, table } from "./html"

/** A partner in the admin's results. The email tells apart two of one name. */
export const partnerCell = (p: { id: number; name: string; email: string }) =>
  `<a href="/admin/partners/${p.id}">${esc(p.name)}</a> <span class="muted">${esc(p.email)}</span>`

const NONE = `<span class="muted">—</span>`

/** New customers for each click, like "4.2%". */
const conversion = (s: CampaignStat) =>
  s.clicks && s.converted !== null
    ? `${((s.converted / s.clicks) * 100).toLocaleString("en-US", { maximumFractionDigits: 1 })}%`
    : NONE

export const campaignName = (s: Pick<CampaignStat, "campaign" | "code" | "archived">) =>
  s.campaign === null
    ? `<span class="muted">No campaign</span>`
    : `${esc(s.campaign)} <code class="muted">${esc(s.code)}</code>${s.archived ? ` <span class="muted">(archived)</span>` : ""}`

/**
 * One row for each campaign, product and currency, with the clicks on the first currency's row.
 * `partners`, for the admin, adds each row's partner and the value of the sales.
 */
export function campaignTable(
  stats: CampaignStat[],
  partners?: Map<number, { id: number; name: string; email: string }>,
): string {
  const counted = stats.some((s) => s.clicks !== null)
  const headers = [
    ...(partners ? ["Partner"] : []),
    "Campaign",
    "Product",
    ...(counted ? ["Clicks"] : []),
    "New customers",
    ...(counted ? ["Conversion"] : []),
    "Sales",
    ...(partners ? ["Sales value"] : []),
    partners ? "Commissions" : "Earned",
  ]
  const rows = stats.flatMap((s) =>
    // Clicks and no sale: one row, without amounts.
    (s.totals.length ? s.totals : [null]).map((t, i) => [
      ...(partners ? [partnerCell(partners.get(s.partner_id)!)] : []),
      campaignName(s),
      esc(productName(s.product)),
      ...(counted ? [i > 0 ? "" : s.clicks === null ? NONE : String(s.clicks)] : []),
      String(t?.referrals ?? 0),
      ...(counted ? [i > 0 ? "" : conversion(s)] : []),
      String(t?.sales ?? 0),
      ...(partners ? [t ? money(t.revenue, t.currency) : NONE] : []),
      t ? money(t.earned, t.currency) : NONE,
    ]),
  )
  const first = partners ? 3 : 2
  return table(
    headers,
    rows,
    headers.map((_, i) => i).filter((i) => i >= first),
  )
}

/** Chooses the dates a report covers. `keep` are hidden fields to send along, and `first` is put before the dates. */
export function rangeForm(action: string, q: URLSearchParams, keep: Record<string, string> = {}, first = ""): string {
  const date = (k: string) => (/^\d{4}-\d{2}-\d{2}$/.test(q.get(k) ?? "") ? q.get(k)! : "")
  return `<form class="inline" method="get" action="${esc(action)}">
  ${Object.entries(keep)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join("")}${first}
  <label class="muted">From <input type="date" name="from" value="${esc(date("from"))}"></label>
  <label class="muted">To <input type="date" name="to" value="${esc(date("to"))}"></label>
  <button class="secondary">Show</button></form>`
}
