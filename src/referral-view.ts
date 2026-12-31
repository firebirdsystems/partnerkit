/** How a commission was worked out, for the portal and the admin's Test page. */

import { productName } from "./config"
import { day, esc, money, percent, stateLabel, table } from "./html"
import type { Referral, ReferralDetail } from "./partner-data"
import { now } from "./time"

/** What became of a commission, as a sentence. `r` is a sale. */
function outcome(r: ReferralDetail): string {
  const paidOut = `Paid out${r.payout_at ? ` on ${esc(day(r.payout_at))}` : ""}, in <a href="/portal/referrals?payout=${encodeURIComponent(r.payout_id ?? "")}">payout ${esc(r.payout_id)}</a>.`
  if (r.reversed_reason === "outside_window") {
    const span = r.window_months === null ? "the time we pay for" : months(r.window_months)
    const late =
      r.window_payments === null
        ? `This payment came more than ${span} after the customer's first commissioned payment, so it earns nothing.`
        : `This came after ${firstPayments(r.window_payments)}, and the terms it was recorded under pay on no later one, so it earns nothing.`
    // Stripe can report the customer's first payment last, after this sale was paid out. See
    // closeWindow.
    return r.state === "paid"
      ? `${paidOut} ${late} We found that out after paying you, so the payout stands and an adjustment takes the commission back.`
      : late
  }
  // The daily run hasn't come yet, or the refund total is unclear (see unclearRefundTotals).
  if (r.state === "held" && r.payable_at <= now())
    return `Its hold ended on ${esc(day(r.payable_at))}. It becomes payable at the next daily update, or once a refund or dispute on the payment has been confirmed.`
  if (r.state === "held")
    return `Held until ${esc(day(r.payable_at))}, so that a refund or chargeback can settle first. Then it becomes payable.`
  if (r.state === "payable") return "Payable: it goes out with your next payout, once your balance reaches the minimum."
  if (r.state === "paid") return paidOut
  if (r.reversed_reason === "refund")
    return "The customer's payment was refunded, in full or all but an amount too small to earn anything."
  if (r.reversed_reason === "dispute")
    // The ledger gives the same reason to a dispute still open and one that was lost.
    return "The customer disputed the payment with their bank and the money was taken back, so it earns nothing. If a dispute that is still open is won, the commission comes back."
  if (r.reversed_reason === "self_referral")
    return "The purchase was made with your own email address, and buying through your own link doesn't earn a commission."
  return "Reversed, so it earns nothing."
}

const months = (n: number) => (n === 1 ? "a month" : `${n} months`)
const firstPayments = (n: number) => `the customer's first ${n === 1 ? "payment" : `${n} payments`}`

/** Why an adjustment row was made, by the name its plan carries (see commissions.ts). */
const ADJUSTMENT_NOTES: Record<string, string> = {
  Refund: "refunded after this was paid out",
  Dispute: "disputed after this was paid out",
  Reinstated: "a refund or dispute was undone",
  "Outside window": "outside the window, after this was paid out",
  "Payout difference": "the payout sent differed from your balance; its two rows cancel out",
}

function invoiceNote(r: ReferralDetail): string {
  if (!r.invoice) return ""
  if (r.fixed_cents !== null)
    return `<p class="muted">The fixed amount is for the whole invoice. It is divided between the invoice's payments by how much each one paid, and the shares add up to it exactly. Each payment has its own row under Referrals.</p>`
  return `<p class="muted">The commission is worked out and rounded once, on the whole invoice, then divided between its payments by how much each one paid. The shares add up to it exactly, so one share can differ slightly from your rate applied to that payment alone. Each payment has its own row under Referrals.</p>`
}

function windowNote(r: ReferralDetail): string {
  if (r.window_payments !== null)
    return `<p class="muted">Recorded under terms that pay on ${firstPayments(r.window_payments)} only.</p>`
  if (r.window_months !== null)
    return `<p class="muted">Recorded under terms that pay on a customer's payments for ${months(r.window_months)} from their first.</p>`
  return ""
}

/** Also used by the admin's Test page, for a commission no partner has. */
export function referralView(r: ReferralDetail): string {
  const cash = (cents: number) => money(cents, r.currency)
  const live = (row: Referral) => (row.state === "reversed" ? 0 : row.amount_cents)
  // A sale not yet paid out is reduced in place. One already paid out gains adjustment rows.
  const inPlace = live(r) - r.earned_cents
  const rate =
    r.fixed_cents === null
      ? ["Your rate when it was recorded", percent(r.rate_bps)]
      : ["Your fixed amount for a payment, when it was recorded", cash(r.fixed_cents)]
  const rows = [
    ...(r.invoice
      ? [
          [
            `The customer's whole invoice, paid in ${r.invoice.payments} payments, after any discount and before tax`,
            cash(r.invoice.basis_cents),
          ],
          rate,
          ["Commission on the whole invoice", cash(r.invoice.earned_cents)],
          ["This payment's part of the invoice", cash(r.basis_cents)],
          ["This payment's share of the commission", cash(r.earned_cents)],
        ]
      : [
          ["The customer paid, after any discount and before tax", cash(r.basis_cents)],
          rate,
          ["Commission", cash(r.earned_cents)],
        ]),
    ...(inPlace === 0
      ? []
      : [
          [
            r.state === "reversed"
              ? `Reversed${r.reversed_reason ? ` (${esc(r.reversed_reason.replace("_", " "))})` : ""}`
              : "Changed by a refund or dispute of part of the payment",
            cash(inPlace),
          ],
        ]),
    ...r.adjustments.map((a) => [
      `${esc(day(a.paid_at))}: ${esc(a.plan)}${ADJUSTMENT_NOTES[a.plan] ? ` <span class="muted">(${esc(ADJUSTMENT_NOTES[a.plan])})</span>` : ""} · <span class="state-${esc(a.state)}">${esc(stateLabel(a))}</span>`,
      cash(live(a)),
    ]),
    [
      "<strong>It earns you</strong>",
      `<strong>${cash(r.adjustments.reduce((sum, a) => sum + live(a), live(r)))}</strong>`,
    ],
  ]
  return `<h1>Commission <span class="muted">of ${esc(day(r.paid_at))}</span></h1>
<p>${esc(productName(r.product))} · ${esc(r.plan)}${r.campaign === null ? "" : ` · by your campaign ${esc(r.campaign)}`}</p>
${table(["", ""], rows, [1])}
${invoiceNote(r)}
<p>${outcome(r)}</p>
${windowNote(r)}`
}
