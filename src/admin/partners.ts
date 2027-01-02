/** The partner list and one partner's page. */

import { agreementRecord } from "../agreement"
import { untestedNotice } from "./test"
import { CODE_PATTERN } from "../codes"
import type { CommissionRow } from "../commissions"
import { productConfig, productName, program } from "../config"
import type { Env, Product } from "../env"
import { day, esc, money, percent, percentNumber, stateLabel, table } from "../html"
import { toUnits } from "../money"
import { type PartnerRow, REQUESTED_CLASH } from "../partner-data"
import { paypalHeldUntil } from "../partner-fields"
import { render } from "./layout"

interface BalanceRow {
  partner_id: number
  currency: string
  held: number
  payable: number
  paid: number
}

async function balancesByPartner(env: Env, partnerId: number | null = null): Promise<Map<number, BalanceRow[]>> {
  const { results } = await env
    .DB!.prepare(
      `SELECT partner_id, currency,
         SUM(CASE WHEN state = 'held' THEN amount_cents ELSE 0 END) AS held,
         SUM(CASE WHEN state = 'payable' THEN amount_cents ELSE 0 END) AS payable,
         SUM(CASE WHEN state = 'paid' THEN amount_cents ELSE 0 END) AS paid
       FROM commissions WHERE state <> 'reversed' ${partnerId === null ? "" : "AND partner_id = ?"} GROUP BY partner_id, currency`,
    )
    .bind(...(partnerId === null ? [] : [partnerId]))
    .all<BalanceRow>()
  const map = new Map<number, BalanceRow[]>()
  for (const r of results) map.set(r.partner_id, [...(map.get(r.partner_id) ?? []), r])
  return map
}

const sumCell = (rows: BalanceRow[] | undefined, key: "held" | "payable" | "paid") =>
  (rows ?? [])
    .filter((r) => r[key] !== 0)
    .map((r) => money(r[key], r.currency))
    .join("<br>") || `<span class="muted">—</span>`

/** requested_clash comes from REQUESTED_CLASH in partner-data.ts. */
type Application = PartnerRow & { requested_clash: "taken" | "shared" | null }

/** Turned down, never approved. A partner disabled after approval has an approved_at. */
export const isDeclined = (p: PartnerRow) => p.status === "disabled" && !p.approved_at

/** Prefilled with the requested code unless it is taken. */
const approveForm = (p: Application) => {
  const asked = p.requested_code?.toUpperCase() ?? ""
  const prefill = asked && p.requested_clash !== "taken" ? ` value="${esc(asked)}"` : ""
  const note = !p.requested_clash
    ? ""
    : p.requested_clash === "taken"
      ? ` <span class="muted">asked for ${esc(asked)}, taken</span>`
      : ` <span class="muted">another application asked for ${esc(asked)} too</span>`
  return `<form class="inline" method="post" action="/admin/partners/${p.id}/approve">
     <input name="code" placeholder="CODE"${prefill} required pattern="${CODE_PATTERN}" size="12"><button>Approve</button>${note}</form>`
}

const applicationForms = (p: Application) => `${approveForm(p)}
   <form class="inline" method="post" action="/admin/partners/${p.id}/decline"><button class="secondary">Decline</button></form>`

export async function overview(env: Env, flash: string): Promise<Response> {
  const db = env.DB!
  const agreement = program().agreement
  const [{ results: partners }, balances, untestedNote, { results: accepted }] = await Promise.all([
    db
      .prepare(
        `SELECT p.*, (SELECT code FROM codes WHERE partner_id = p.id AND disabled_at IS NULL AND campaign IS NULL) AS code, ${REQUESTED_CLASH}
         FROM partners p ORDER BY p.status = 'pending' DESC, p.name COLLATE NOCASE`,
      )
      .all<Application & { code: string | null }>(),
    balancesByPartner(env),
    untestedNotice(env),
    agreement
      ? db
          .prepare("SELECT partner_id FROM agreements WHERE version = ?")
          .bind(agreement.version)
          .all<{ partner_id: number }>()
      : { results: [] },
  ])
  const agreed = new Set(accepted.map((a) => a.partner_id))

  const pending = partners.filter((p) => p.status === "pending")
  const others = partners.filter((p) => p.status !== "pending")

  const pendingRows = pending.map((p) => [
    `<a href="/admin/partners/${p.id}">${esc(p.name)}</a>`,
    esc(p.email),
    esc(day(p.created_at)),
    `<span class="muted">${esc(p.notes ?? "")}</span>`,
    applicationForms(p),
  ])

  const partnerRows = others.map((p) => [
    `<a href="/admin/partners/${p.id}">${esc(p.name)}</a>`,
    p.code ? `<code>${esc(p.code.toUpperCase())}</code>` : `<span class="muted">—</span>`,
    esc(p.status),
    sumCell(balances.get(p.id), "held"),
    sumCell(balances.get(p.id), "payable"),
    sumCell(balances.get(p.id), "paid"),
    ...(agreement ? [agreed.has(p.id) ? "accepted" : `<span class="muted">not accepted</span>`] : []),
  ])

  return render(
    "Partners",
    `${flash}${untestedNote}
<h1>Partners</h1>
<h2>Applications</h2>
${table(["Name", "Email", "Applied", "Notes", ""], pendingRows)}
<h2>Partners</h2>
${table(["Name", "Code", "Status", "Held", "Payable", "Paid out", ...(agreement ? ["Current terms"] : [])], partnerRows, [3, 4, 5])}
<h2>Add a partner</h2>
<form class="stack" method="post" action="/admin/partners">
  <input name="name" placeholder="Name" required>
  <input name="email" type="email" placeholder="Email (login and contact)" required>
  <input name="paypal_email" type="email" placeholder="PayPal email (optional)">
  <input name="code" placeholder="Code, e.g. SARAH" required pattern="${CODE_PATTERN}">
  <button>Add as active partner</button>
</form>
<p><a href="/admin/import">Import many from a CSV</a></p>`,
  )
}

export const commissionCells = (c: CommissionRow): string[] => [
  esc(day(c.paid_at)),
  esc(productName(c.product)),
  esc(c.plan) + (c.parent_id ? ` <span class="muted">(on ${esc(c.parent_id)})</span>` : ""),
  money(c.amount_cents, c.currency),
  `<span class="state-${esc(c.state)}">${esc(stateLabel(c))}</span>`,
  `<code>${esc(c.id)}</code>`,
  `<code>${esc(c.customer_ref ?? "")}</code>`,
]

/** The emails the edit form showed. If they differ on save, the partner changed one since. */
export const shownTo = (p: Pick<PartnerRow, "email" | "paypal_email">) => `${p.email} ${p.paypal_email ?? ""}`.trim()

export const NOTES: Record<string, string> = {
  self_referral: "Customer email matches the partner's email or PayPal email.",
  outside_window: "Billed after the commission window, which starts at the customer's first payment.",
}

export async function partnerPage(env: Env, flash: string, id: number): Promise<Response> {
  const db = env.DB!
  const [
    p,
    { results: codes },
    { results: commissions },
    { results: payouts },
    balanceMap,
    { results: rates },
    { results: amounts },
    { results: currencies },
  ] = await Promise.all([
    db.prepare(`SELECT p.*, ${REQUESTED_CLASH} FROM partners p WHERE p.id = ?`).bind(id).first<Application>(),
    db
      .prepare("SELECT * FROM codes WHERE partner_id = ? ORDER BY created_at DESC")
      .bind(id)
      .all<{ code: string; created_at: string; disabled_at: string | null; campaign: string | null }>(),
    db
      .prepare("SELECT * FROM commissions WHERE partner_id = ? ORDER BY paid_at DESC, id LIMIT 500")
      .bind(id)
      .all<CommissionRow>(),
    db.prepare("SELECT * FROM payouts WHERE partner_id = ? ORDER BY paid_at DESC").bind(id).all<{
      id: string
      amount_cents: number
      currency: string
      paypal_ref: string
      paid_at: string
      created_by: string
    }>(),
    balancesByPartner(env, id),
    db
      .prepare("SELECT product, rate_bps, set_at FROM partner_rates WHERE partner_id = ?")
      .bind(id)
      .all<{ product: Product; rate_bps: number; set_at: string }>(),
    db
      .prepare(
        "SELECT product, currency, cents, set_at FROM partner_amounts WHERE partner_id = ? ORDER BY product, currency",
      )
      .bind(id)
      .all<{ product: Product; currency: string; cents: number; set_at: string }>(),
    // Include reversed sales: a refund can arrive between sending the money and recording it.
    db
      .prepare("SELECT DISTINCT currency FROM commissions WHERE partner_id = ? AND parent_id IS NULL ORDER BY currency")
      .bind(id)
      .all<{ currency: string }>(),
  ])
  if (!p) return new Response("Not found", { status: 404 })
  const rateFields = Object.entries(program().products)
    .map(([product, { name, terms }]) => {
      if (terms.amounts)
        return Object.entries(terms.amounts)
          .map(([currency, cents]) => {
            const own = amounts.find((a) => a.product === product && a.currency === currency)
            return `<label>${esc(name)}, a payment in ${currency.toUpperCase()}
    <input name="${product}.${currency}" value="${own ? toUnits(own.cents, currency) : ""}" placeholder="${toUnits(cents, currency)}" size="8" inputmode="decimal">
    <span class="muted">program ${money(cents, currency)}${own ? `; own amount since ${esc(day(own.set_at))}` : ""}</span></label>`
          })
          .join("")
      const own = rates.find((r) => r.product === product)
      return `<label>${esc(name)}
    <input name="${product}" value="${own ? percentNumber(own.rate_bps) : ""}" placeholder="${percentNumber(terms.rateBps!)}" size="6" inputmode="decimal">%
    <span class="muted">program ${percent(terms.rateBps!)}${own ? `; own rate since ${esc(day(own.set_at))}` : ""}</span></label>`
    })
    .join("")
  // Own rates and amounts that don't apply under the current terms.
  const setAside = [
    ...rates
      .filter((r) => productConfig(r.product)?.terms.amounts)
      .map((r) => `${productName(r.product)} ${percent(r.rate_bps)}, since ${day(r.set_at)}`),
    ...amounts
      .filter((a) => {
        const config = productConfig(a.product)
        return config && !Object.hasOwn(config.terms.amounts ?? {}, a.currency)
      })
      .map((a) => `${productName(a.product)} ${money(a.cents, a.currency)}, since ${day(a.set_at)}`),
  ]
  const balances = balanceMap.get(id)

  const codeRows = codes
    .filter((c) => c.campaign === null)
    .map((c) => [
      `<code>${esc(c.code.toUpperCase())}</code>`,
      esc(day(c.created_at)),
      c.disabled_at ? `retired ${esc(day(c.disabled_at))}` : "live",
    ])
  const campaignRows = codes
    .filter((c) => c.campaign !== null)
    .map((c) => [
      esc(c.campaign),
      `<code>${esc(c.code.toUpperCase())}</code>`,
      esc(day(c.created_at)),
      c.disabled_at ? `archived ${esc(day(c.disabled_at))}` : "live",
    ])
  const payoutRows = payouts.map((po) => [
    esc(day(po.paid_at)),
    money(po.amount_cents, po.currency),
    esc(po.paypal_ref),
    esc(po.created_by),
    `<code>${esc(po.id)}</code>`,
  ])

  const statusForm =
    p.status === "pending"
      ? applicationForms(p)
      : isDeclined(p)
        ? `<p class="muted">Declined application. You can still approve it.</p>
${approveForm(p)}`
        : `<form class="inline" method="post" action="/admin/partners/${p.id}/status">
         <input type="hidden" name="status" value="${p.status === "active" ? "disabled" : "active"}">
         <button class="secondary">${p.status === "active" ? "Disable" : "Re-enable"}</button></form>${
           p.status === "active"
             ? ` <form class="inline" method="post" action="/admin/partners/${p.id}/invite"><button class="secondary">Resend welcome</button></form>`
             : ""
         }`

  const heldUntil = paypalHeldUntil(p.paypal_changed_at)
  const paypalHold = heldUntil
    ? `<div class="msg err"><p>They changed their PayPal email in the portal on ${esc(day(p.paypal_changed_at!))}:
${p.paypal_previous_email ? `from ${esc(p.paypal_previous_email)} ` : ""}to ${esc(p.paypal_email ?? "(none)")}. Payouts are held until ${esc(day(heldUntil))}.
Check with them (not only by email: a stolen session could have changed that too) before confirming.
${p.paypal_previous_email ? `To undo it, set the PayPal email back to ${esc(p.paypal_previous_email)} below.` : ""}</p>
<form class="inline" method="post" action="/admin/partners/${p.id}/confirm-paypal"><input type="hidden" name="paypal_email" value="${esc(p.paypal_email ?? "")}">
<button class="secondary">Confirm the new PayPal email</button></form></div>`
    : ""

  return render(
    p.name,
    `${flash}
<h1>${esc(p.name)} <span class="muted">· ${esc(p.status)}</span></h1>
${paypalHold}
<div>${statusForm}</div>
${table(["Held", "Payable", "Paid out"], [[sumCell(balances, "held"), sumCell(balances, "payable"), sumCell(balances, "paid")]], [0, 1, 2])}
<h2>Details</h2>
<form class="stack" method="post" action="/admin/partners/${p.id}/edit">
  <label>Name <input name="name" value="${esc(p.name)}" required></label>
  <input type="hidden" name="shown" value="${esc(shownTo(p))}">
  <label>Email <input name="email" type="email" value="${esc(p.email)}" required></label>
  <label>PayPal email <input name="paypal_email" type="email" value="${esc(p.paypal_email ?? "")}"></label>
  <label>Notes <textarea name="notes" rows="3">${esc(p.notes ?? "")}</textarea></label>
  <button>Save</button>
</form>
${await agreementRecord(env, id)}<h2>Rates</h2>
<form class="stack" method="post" action="/admin/partners/${p.id}/rates">
  ${rateFields}
  <span class="muted">Blank uses the program's rate or amount. A change applies to payments recorded after it; recorded rows keep theirs.</span>
  <button>Save rates</button>
</form>
${setAside.length ? `<p class="muted">Set aside, because the product's terms in the config no longer pay that way: ${esc(setAside.join("; "))}. ${setAside.length === 1 ? "It counts" : "They count"} again if the terms go back, so tell this partner what they earn now.</p>` : ""}
<h2>Codes</h2>
${table(["Code", "Created", "State"], codeRows)}
${
  p.status === "active"
    ? `<div><form class="inline" method="post" action="/admin/partners/${p.id}/code">
  <input name="code" placeholder="New code" required pattern="${CODE_PATTERN}" size="12">
  <button class="secondary">Retire live code and use this</button></form></div>`
    : ""
}
<h2>Campaigns</h2>
<p class="muted">Codes they made in the portal, each for one place they post their link. All of them credit this partner, archived or not,
and stop with the partner if you disable them. Their results are under <a href="/admin/campaigns?partner=${p.id}&amp;by=campaign">Results</a>.</p>
${table(["Name", "Code", "Created", "State"], campaignRows)}
<h2>Commissions</h2>
${table(["Paid", "Product", "Plan", "Amount", "State", "Stripe id", "Customer"], commissions.map(commissionCells), [3])}
<h2>Payouts</h2>
${table(["Date", "Amount", "Reference", "By", "Id"], payoutRows, [1])}
${
  currencies.length
    ? `<h3>Record a payment already sent</h3>
<p class="muted">For a payment the <a href="/admin/payouts">payouts page</a> no longer offers to record, because the balance changed after you sent it.
A payment from a PayPal file is recorded on the payouts page, not here.
Any difference from the payable balance carries over to the next payout.</p>
<form class="inline" method="post" action="/admin/payouts">
  <input type="hidden" name="partner_id" value="${p.id}"><input type="hidden" name="sent" value="1">
  <input name="amount" placeholder="Amount sent" required size="10" inputmode="decimal">
  <select name="currency" aria-label="Currency">${currencies.map((c) => `<option value="${esc(c.currency)}">${esc(c.currency.toUpperCase())}</option>`).join("")}</select>
  <select name="paid_with" aria-label="Paid with"><option value="paypal">PayPal</option><option value="other"${p.paypal_email ? "" : " selected"}>Another way</option></select>
  <input name="paypal_ref" placeholder="Transaction id of this payment" required size="26">
  <button class="secondary">Record as sent</button></form>`
    : ""
}`,
  )
}
