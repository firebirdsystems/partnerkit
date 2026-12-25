/** Payable balances, the PayPal file, and recording a payout. */

import { minimumPayout, recordPayout } from "../commissions"
import { payoutEmail, sendEmail } from "../email"
import type { Env } from "../env"
import { back, day, esc, money, table } from "../html"
import { fromUnits } from "../money"
import { paypalHeldUntil } from "../partner-fields"
import {
  type FileRow,
  PAYPAL_FILE_ROWS,
  fileText,
  makeFile,
  openFiles,
  paypalAmount,
  safeAddress,
} from "../paypal-file"
import { render } from "./layout"

interface PayableRow {
  id: number
  name: string
  paypal_email: string | null
  paypal_changed_at: string | null
  currency: string
  payable: number
  n: number
}

/** Each partner's payable balance by currency, largest first. */
async function payableBalances(env: Env): Promise<PayableRow[]> {
  const { results } = await env
    .DB!.prepare(
      `SELECT p.id, p.name, p.paypal_email, p.paypal_changed_at, c.currency, SUM(c.amount_cents) AS payable, COUNT(*) AS n
       FROM commissions c JOIN partners p ON p.id = c.partner_id
       WHERE c.state = 'payable' GROUP BY p.id, c.currency ORDER BY payable DESC, p.id`,
    )
    .all<PayableRow>()
  return results
}

/** A balance that can be sent now: at or above the minimum, to a PayPal email that isn't on hold. */
const canPay = (r: PayableRow) =>
  r.payable >= minimumPayout(r.currency) && !!r.paypal_email && !paypalHeldUntil(r.paypal_changed_at)

/** Whether a balance goes in a new PayPal file: one that can be paid, to an address and in an amount a file can hold. */
const inPaypalFile = (r: PayableRow) =>
  canPay(r) && safeAddress(r.paypal_email!) && paypalAmount(r.payable, r.currency) !== null

/** The open file in a currency, as it was made. A file with nothing left to record is gone. */
export async function paypalFile(env: Env, asked: string | null, at: string | null): Promise<Response> {
  const file = (await openFiles(env)).get((asked ?? "").toLowerCase())
  // The link names the file the page showed: not another made in its place since.
  if (!file || file.at !== at) return new Response("Not found", { status: 404 })
  return new Response(fileText(file), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="paypal-payouts-${file.currency}-${file.at.slice(0, 10)}.csv"`,
      "Cache-Control": "no-store",
    },
  })
}

/** Makes the file in a currency from the balances that can go in one, unless one is still open. */
export async function makePaypalFile(env: Env, asked: string): Promise<Response> {
  const currency = asked.toLowerCase()
  const code = currency.toUpperCase()
  const open = () => `The ${code} file has payments to record. Record them, or forget the file.`
  if ((await openFiles(env)).has(currency)) return back("/admin/payouts", "err", open())
  const rows = (await payableBalances(env))
    .filter((r) => r.currency === currency && inPaypalFile(r))
    .slice(0, PAYPAL_FILE_ROWS)
    .map((r) => ({ id: r.id, email: r.paypal_email!, cents: r.payable }))
  if (!rows.length) return back("/admin/payouts", "err", "No balance can go in a file in that currency.")
  const n = await makeFile(env, currency, rows)
  if (!n) {
    // Another file was made meanwhile, or every balance was paid or changed.
    const text = (await openFiles(env)).has(currency) ? open() : "The balances changed as the file was made. Try again."
    return back("/admin/payouts", "err", text)
  }
  return back(
    "/admin/payouts",
    "msg",
    `Made the ${code} file, with ${n} payment${n === 1 ? "" : "s"}. Download it below and upload it to PayPal Payouts, then record each payment.`,
  )
}

/** The form that records a payment. `fileAt` makes it the partner's payment in the PayPal file made then. */
const recordForm = (partnerId: number, email: string, currency: string, cents: number, fileAt = "") =>
  `<form class="inline" method="post" action="/admin/payouts">
             ${fileAt ? `<input type="hidden" name="file_at" value="${esc(fileAt)}">` : ""}<input type="hidden" name="partner_id" value="${partnerId}"><input type="hidden" name="paypal_email" value="${esc(email)}"><input type="hidden" name="currency" value="${esc(currency)}"><input type="hidden" name="amount_cents" value="${cents}">
             <input name="paypal_ref" placeholder="Transaction id of this payment" title="The id of this one payment, not of a batch" required size="26"><button>Record payout</button></form>`

export async function payoutsPage(env: Env, flash: string): Promise<Response> {
  const [results, files] = await Promise.all([payableBalances(env), openFiles(env)])
  const sent = (id: number, currency: string) => files.get(currency)?.waiting.find((w) => w.id === id)

  // A payment in a file is recorded as the file has it, whatever the balance and the address are now.
  const fromFile = (id: number, currency: string, w: FileRow) =>
    `${recordForm(id, w.email, currency, w.cents, files.get(currency)!.at)} <span class="muted">${money(w.cents, currency)} to ${esc(w.email)} in the file of ${esc(day(files.get(currency)!.at))}</span>`

  const rows = results.map((r) => {
    const minimum = minimumPayout(r.currency)
    const due = r.payable >= minimum
    const heldUntil = paypalHeldUntil(r.paypal_changed_at)
    const w = sent(r.id, r.currency)
    const action = w
      ? fromFile(r.id, r.currency, w)
      : !due
        ? `<span class="muted">below ${money(minimum, r.currency)}; rolls over</span>`
        : !r.paypal_email
          ? `<span class="state-reversed">no PayPal email</span>`
          : heldUntil
            ? `<span class="state-reversed">PayPal email changed in the portal; held until ${esc(day(heldUntil))} (see their page)</span>`
            : recordForm(r.id, r.paypal_email, r.currency, r.payable) +
              (files.has(r.currency) || inPaypalFile(r)
                ? ""
                : ` <span class="muted">not for a file; pay by hand</span>`)
    return [
      `<a href="/admin/partners/${r.id}">${esc(r.name)}</a>`,
      esc(r.paypal_email ?? ""),
      String(r.n),
      money(r.payable, r.currency),
      action,
    ]
  })

  // A payment in a file whose balance has since gone, to a refund, still has to be recorded.
  const gone = [...files.values()].flatMap((f) =>
    f.waiting
      .filter((w) => !results.some((r) => r.id === w.id && r.currency === f.currency))
      .map((w) => ({ ...w, currency: f.currency })),
  )
  if (gone.length) {
    const { results: named } = await env
      .DB!.prepare(`SELECT id, name, paypal_email FROM partners WHERE id IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(gone.map((g) => g.id)))
      .all<{ id: number; name: string; paypal_email: string | null }>()
    for (const g of gone) {
      const p = named.find((n) => n.id === g.id)
      rows.push([
        `<a href="/admin/partners/${g.id}">${esc(p?.name ?? "")}</a>`,
        esc(p?.paypal_email ?? ""),
        "0",
        money(0, g.currency),
        fromFile(g.id, g.currency, g),
      ])
    }
  }

  const fileLines = [...new Set([...files.keys(), ...results.filter(inPaypalFile).map((r) => r.currency)])]
    .sort()
    .map((c) => {
      const code = esc(c.toUpperCase())
      const f = files.get(c)
      const hidden = `<input type="hidden" name="currency" value="${esc(c)}">`
      if (!f) {
        const n = Math.min(results.filter((r) => r.currency === c && inPaypalFile(r)).length, PAYPAL_FILE_ROWS)
        return `<form class="inline" method="post" action="/admin/payouts/file">${hidden}<button class="secondary">Make the ${code} file (${n} payment${n === 1 ? "" : "s"})</button></form>`
      }
      return `<p>${code} file of ${esc(day(f.at))}: ${f.waiting.length} of ${f.rows.length} payment${f.rows.length === 1 ? "" : "s"} to record. <a href="/admin/payouts.csv?currency=${esc(c)}&amp;at=${encodeURIComponent(f.at)}">Download it</a>
<form class="inline" method="post" action="/admin/payouts/forget">${hidden}<input type="hidden" name="at" value="${esc(f.at)}"><button class="secondary">Forget it</button></form>
<span class="muted">Forget it only if you never uploaded it, or once you have recorded every payment in it that PayPal sent and the rest failed or came back.</span></p>`
    })

  return render(
    "Payouts",
    `${flash}
<h1>Payable balances</h1>
<p class="muted">Send each payment in PayPal as a business payment (Payouts, or goods and services; never friends and family),
then record it here with PayPal's transaction id. Recording marks every payable row of that partner and currency paid.
If a balance changes after you have sent a payment, you can still record what you sent.</p>
${
  fileLines.length
    ? `<h2>PayPal files</h2>
<p class="muted">To send payments together, make a file and upload it to PayPal Payouts, one currency to a file. PayPal gives each payment its own
transaction id, to record below. No new file is made in a currency until every payment in the last one is recorded.</p>
${fileLines.join("\n")}`
    : ""
}
${table(["Partner", "PayPal", "Rows", "Payable", ""], rows, [2, 3])}`,
  )
}

export async function payout(env: Env, origin: string, field: (k: string) => string, admin: string): Promise<Response> {
  const partnerId = Number(field("partner_id"))
  const currency = field("currency").toLowerCase()
  const ref = field("paypal_ref")
  // The balance the admin saw and sent in PayPal. If it changed since, they
  // are asked whether the payment has gone; "sent" is their yes.
  // The form on the partner's page gives "amount", as typed, instead.
  const sent = field("sent") === "1"
  const expected = field("amount_cents")
    ? Number(field("amount_cents"))
    : sent
      ? fromUnits(field("amount"), currency)
      : null
  if (expected !== null && !Number.isInteger(expected)) {
    return back("/admin/payouts", "err", "The expected amount isn't a whole number of cents. Reload and try again.")
  }
  if (!Number.isInteger(partnerId) || partnerId <= 0 || !/^[a-z]{3}$/.test(currency) || !ref || ref.length > 100) {
    return back("/admin/payouts", "err", "A partner, currency and PayPal reference are required.")
  }
  // Refuse only a payment to the address on hold. One already sent still has to
  // be recorded, whether the admin says so or the page showed the old address.
  const partner = await env
    .DB!.prepare("SELECT name, email, status, paypal_email, paypal_changed_at FROM partners WHERE id = ?")
    .bind(partnerId)
    .first<{
      name: string
      email: string
      status: string
      paypal_email: string | null
      paypal_changed_at: string | null
    }>()
  const heldUntil = paypalHeldUntil(partner?.paypal_changed_at ?? null)
  const paidTo = field("paypal_email")
  // Nor is a payment in a file refused: its address wasn't on hold when the file was made, and it may have gone.
  // Only a payment recorded from the file's own form is the file's: another to the partner leaves it waiting.
  const fileAt = field("file_at") || null
  const waiting = async () => {
    const file = fileAt ? (await openFiles(env)).get(currency) : undefined
    return file?.at === fileAt ? file.waiting.find((w) => w.id === partnerId && w.email === paidTo) : undefined
  }
  const inFile = !!heldUntil && !!(await waiting())
  if (!sent && heldUntil && !inFile && (!paidTo || paidTo === partner?.paypal_email)) {
    return back(
      "/admin/payouts",
      "err",
      `The partner changed their PayPal email in the portal; payouts to it are held until ${day(heldUntil)}. Their page shows the change and how to confirm it.`,
    )
  }
  if (sent && (expected === null || expected <= 0)) {
    return back("/admin/payouts", "err", "Enter the amount sent, such as 30.00.")
  }
  const result = await recordPayout(env, partnerId, currency, ref, admin, expected, sent, fileAt)
  if (result.ok) {
    const amount = money(result.amountCents, currency)
    const told =
      partner &&
      (await sendEmail(
        env,
        payoutEmail(
          partner.email,
          partner.name,
          { amount, paypalRef: ref, paypalEmail: paidTo },
          partner.status === "active" ? `${origin}/portal/payouts` : null,
          env.ADMIN_EMAIL,
        ),
      ))
    return back(
      "/admin/payouts",
      "msg",
      `Recorded ${amount} (${result.id}).${told ? "" : " The email telling the partner could not be sent."}`,
    )
  }
  if (expected === null) return back("/admin/payouts", "err", result.error)
  // A payment in a file was sent, though the minimum has since been raised above it: it is recorded as sent too.
  const under =
    result.balanceCents === undefined &&
    !sent &&
    expected < minimumPayout(currency) &&
    (await waiting())?.cents === expected
  const balance = result.balanceCents ?? (under ? expected : undefined)
  if (balance === undefined) return back("/admin/payouts", "err", result.error)

  const was = money(expected, currency)
  const hidden = {
    partner_id: partnerId,
    paypal_email: paidTo,
    currency,
    amount_cents: expected,
    paypal_ref: ref,
    ...(fileAt && { file_at: fileAt }),
  }
  return render(
    "Balance changed",
    `<h1>The balance changed</h1>
<p>${
      under
        ? `The payable balance is ${was}, as in the file, but that is below the minimum payout now.`
        : `The payable balance was ${was} when the page loaded and is ${money(balance, currency)} now.`
    }
Nothing has been recorded.</p>
${
  under
    ? `<p>If ${was} has already been sent as ${esc(ref)}, record it as sent.</p>`
    : `<p>If the payment has not gone out, <a href="/admin/payouts">go back</a> and send the new amount.</p>
<p>If ${was} has already been sent as ${esc(ref)}, record it as sent. The difference comes off the partner's next
payout, or is added to it.</p>`
}
<form method="post" action="/admin/payouts">
${Object.entries(hidden)
  .map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(String(v))}">`)
  .join("")}<input type="hidden" name="sent" value="1">
<button>Record ${was} as sent</button></form>`,
  )
}
