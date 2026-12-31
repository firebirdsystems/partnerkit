/** Sales and commissions by partner, product or campaign. Every view adds up campaignStats, so they agree. */

import { type CampaignStat, type CampaignTotals, campaignStats } from "../campaigns"
import { campaignTable, partnerCell, rangeForm } from "../campaign-view"
import { productName } from "../config"
import { csv, toSpreadsheetNumber } from "../csv"
import type { Env } from "../env"
import { esc, money, table } from "../html"
import { dateRange } from "../time"
import { render } from "./layout"

const GROUPS = {
  both: "Partner and product",
  partner: "Partner",
  product: "Product",
  campaign: "Campaign",
}
type Group = keyof typeof GROUPS

const groupOf = (query: URLSearchParams, otherwise: Group): Group => {
  const by = query.get("by") ?? ""
  return Object.hasOwn(GROUPS, by) ? (by as Group) : otherwise
}

interface Partner {
  id: number
  name: string
  email: string
}
type Partners = Map<number, Partner>

/** One line of a view, in one currency. The names are null when the view adds them together. */
interface Line extends CampaignTotals {
  partner: Partner | null
  product: string | null
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** Adds the campaigns up by whichever of partner and product are asked for, and always by currency. */
function addUp(stats: CampaignStat[], partners: Partners, by: { partner: boolean; product: boolean }): Line[] {
  const lines = new Map<string, Line>()
  for (const s of stats)
    for (const t of s.totals) {
      const key = [by.partner && s.partner_id, by.product && s.product, t.currency].join(" ")
      const line = lines.get(key) ?? {
        partner: by.partner ? partners.get(s.partner_id)! : null,
        product: by.product ? s.product : null,
        currency: t.currency,
        referrals: 0,
        sales: 0,
        revenue: 0,
        earned: 0,
      }
      line.referrals += t.referrals
      line.sales += t.sales
      line.revenue += t.revenue
      line.earned += t.earned
      lines.set(key, line)
    }
  const product = (l: Line) => (l.product === null ? "" : productName(l.product).toLowerCase())
  return [...lines.values()].sort(
    (a, b) =>
      compare(a.partner?.name.toLowerCase() ?? "", b.partner?.name.toLowerCase() ?? "") ||
      (a.partner?.id ?? 0) - (b.partner?.id ?? 0) ||
      compare(product(a), product(b)) ||
      compare(a.product ?? "", b.product ?? "") ||
      compare(a.currency, b.currency),
  )
}

const linesFor = (group: Exclude<Group, "campaign">, stats: CampaignStat[], partners: Partners) =>
  addUp(stats, partners, { partner: group !== "product", product: group !== "partner" })

async function results(env: Env, query: URLSearchParams) {
  const asked = query.get("partner") ?? ""
  const partnerId = /^\d+$/.test(asked) ? Number(asked) : undefined
  const stats = await campaignStats(env, { partnerId, ...dateRange(query) })
  // Second, so that everyone with a sale is there.
  const { results: rows } = await env.DB!.prepare("SELECT id, name, email FROM partners").all<Partner>()
  return { partnerId, stats, partners: new Map(rows.map((p) => [p.id, p])) }
}

const AMOUNTS = ["New customers", "Sales", "Sales value", "Commissions"]
const amounts = (t: CampaignTotals) => [
  String(t.referrals),
  String(t.sales),
  money(t.revenue, t.currency),
  money(t.earned, t.currency),
]

function lineTable(lines: Line[], group: Exclude<Group, "campaign">): string {
  const headers = [...(group === "product" ? [] : ["Partner"]), ...(group === "partner" ? [] : ["Product"])]
  return table(
    [...headers, ...AMOUNTS],
    lines.map((l) => [
      ...(l.partner ? [partnerCell(l.partner)] : []),
      ...(l.product === null ? [] : [esc(productName(l.product))]),
      ...amounts(l),
    ]),
    AMOUNTS.map((_, i) => headers.length + i),
  )
}

export async function resultsPage(env: Env, query: URLSearchParams): Promise<Response> {
  const { partnerId, stats, partners } = await results(env, query)
  const group = groupOf(query, "both")
  const one = partnerId === undefined ? undefined : partners.get(partnerId)?.name
  const keep: Record<string, string> = partnerId === undefined ? {} : { partner: String(partnerId) }
  const everyone = new URLSearchParams({ by: group })
  for (const k of ["from", "to"]) if (query.get(k)) everyone.set(k, query.get(k)!)
  const file = new URLSearchParams([...Object.entries(keep), ...everyone])
  const choice = `<label class="muted">Group by <select name="by">${Object.entries(GROUPS)
    .map(([value, label]) => `<option value="${value}"${value === group ? " selected" : ""}>${label}</option>`)
    .join("")}</select></label>`
  const totals = addUp(stats, partners, { partner: false, product: false })
  return render(
    "Results",
    `<h1>Results${one === undefined ? "" : ` <span class="muted">of ${esc(one)}</span>`}</h1>
<p class="muted">The customers, sales and commissions your partners brought. Only payments that count for a commission are here: not a renewal after the product's <code>months</code> or its first payment, so a customer may have paid you more.
Sales value is before tax: a sale refunded in full is left out, and a partial refund isn't taken off.
Commissions are after refunds; one made after a payout counts on the day it was taken back. A customer is new once for each partner, product and currency.</p>
${
  group === "campaign"
    ? `<p class="muted">A partner makes a campaign in the portal for each place they post their link; a sale by their plain link is under No campaign.
Clicks are shown for products with <code>countClicks</code>, and conversion is new customers for each click: approximate, since a visitor may click in one period and buy in the next. It is left out where a new customer typed a promotion code, who may not have clicked.</p>
`
    : ""
}<p>${rangeForm("/admin/campaigns", query, keep, choice)}${one === undefined ? "" : ` <a href="/admin/campaigns?${esc(everyone.toString())}">All partners</a>`}</p>
${
  totals.length
    ? `<h2>In all</h2>
${table(
  ["Currency", ...AMOUNTS],
  totals.map((t) => [esc(t.currency.toUpperCase()), ...amounts(t)]),
  AMOUNTS.map((_, i) => i + 1),
)}
`
    : ""
}<h2>By ${GROUPS[group].toLowerCase()}</h2>
${group === "campaign" ? campaignTable(stats, partners) : lineTable(linesFor(group, stats, partners), group)}
${stats.length ? `<p><a href="/admin/campaigns.csv?${esc(file.toString())}">Download as a file</a></p>` : ""}`,
  )
}

/** Without `by`, the file is the one by campaign, as it was before there were other groups. */
export async function resultsCsv(env: Env, query: URLSearchParams): Promise<Response> {
  const { stats, partners } = await results(env, query)
  const group = groupOf(query, "campaign")
  if (group === "campaign") return campaignsCsv(stats, partners)
  return csv(
    `results-by-${group === "both" ? "partner-and-product" : group}.csv`,
    [
      ...(group === "product" ? [] : ["partner", "email"]),
      ...(group === "partner" ? [] : ["product"]),
      "currency",
      "new_customers",
      "sales",
      "sales_value",
      "earned",
    ],
    linesFor(group, stats, partners).map((l) => [
      ...(l.partner ? [l.partner.name, l.partner.email] : []),
      ...(l.product === null ? [] : [l.product]),
      l.currency.toUpperCase(),
      l.referrals,
      l.sales,
      toSpreadsheetNumber(l.revenue, l.currency),
      toSpreadsheetNumber(l.earned, l.currency),
    ]),
  )
}

const campaignsCsv = (stats: CampaignStat[], partners: Partners) =>
  csv(
    "campaigns.csv",
    ["partner", "campaign", "code", "product", "currency", "clicks", "new_customers", "sales", "sales_value", "earned"],
    // Clicks go on the first currency's row only, so the column adds up.
    stats.flatMap((s) =>
      (s.totals.length ? s.totals : [null]).map((t, i) => [
        partners.get(s.partner_id)!.name,
        s.campaign,
        s.code,
        s.product,
        t && t.currency.toUpperCase(),
        i > 0 ? null : s.clicks,
        t?.referrals ?? 0,
        t?.sales ?? 0,
        t && toSpreadsheetNumber(t.revenue, t.currency),
        t && toSpreadsheetNumber(t.earned, t.currency),
      ]),
    ),
  )
