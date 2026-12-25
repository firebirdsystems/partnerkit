/**
 * /admin, behind Cloudflare Access.
 *
 *   GET  /admin                          Applications and partners with balances
 *   GET  /admin/partners/:id             One partner: codes, commissions (with customer refs), payouts
 *   GET  /admin/payouts                  Payable balances and the record-payout form
 *   GET  /admin/payouts.csv?currency=    The open file in a currency, as PayPal Payouts takes it
 *   GET  /admin/reversed                 Reversed rows and adjustments
 *   GET  /admin/unrecorded               Sales that named a partner or a product and weren't recorded
 *   GET  /admin/test                     Test referrals: each product, and whether one has worked
 *   GET  /admin/test/:product            A product's test, step by step (admin-test.ts)
 *   GET  /admin/year[?year=]             What each partner was paid in a calendar year
 *   GET  /admin/year.csv[?year=]         The same, as a file
 *   POST /admin/partners                 Add an active partner with a code
 *   POST /admin/partners/:id/approve     Approve an application with a code
 *   POST /admin/partners/:id/decline
 *   POST /admin/partners/:id/edit        Name, emails, notes
 *   POST /admin/partners/:id/code        Retire the live code and set a new one
 *   POST /admin/partners/:id/status      Disable or re-enable
 *   POST /admin/partners/:id/rates       Per-product rates for this partner
 *   POST /admin/partners/:id/invite      Resend the welcome with a new 7-day sign-in link
 *   POST /admin/partners/:id/confirm-paypal  Lift the hold on a PayPal email changed in the portal
 *   POST /admin/test/:product            Start a test, check the key and the link again, or end it
 *   POST /admin/payouts                  Record a PayPal payout already sent
 *   POST /admin/payouts/file             Make the PayPal file in a currency from the balances that can be paid
 *   POST /admin/payouts/forget           Forget a file that was never uploaded
 */

import { accessEmail } from "./access"
import { TEST_PATH, testAction, testPage, testsPage, untestedNotice } from "./admin-test"
import { maybeTestCode } from "./test-referral"
import { minimumPayout, recordPayout, type CommissionRow } from "./commissions"
import { productIds, productName, program } from "./config"
import { payoutEmail, sendEmail, welcomeEmail } from "./email"
import { CODE_HELP, CODE_PATTERN, normalizeCode } from "./codes"
import { isUniqueViolation } from "./d1"
import type { Env, Product } from "./env"
import { json, readForm } from "./http"
import { PARTNER_FIELDS_HELP, partnerFields, paypalHeldUntil } from "./partner-fields"
import { DAY_MS, now } from "./time"
import { fromUnits } from "./money"
import {
  PAYPAL_FILE_ROWS,
  fileText,
  forgetFile,
  makeFile,
  openFiles,
  paypalAmount,
  safeAddress,
  type FileRow,
} from "./paypal-file"
import { back, banner, day, esc, money, page, percent, percentNumber, stateLabel, table } from "./html"
import { REQUESTED_CLASH, liveCode, revokeAccess, sendLoginLink, type PartnerRow } from "./partner-data"
import { csv, toSpreadsheetNumber } from "./portal"
import { UNRECORDED_DAYS, rememberOrigin, type UnrecordedRow } from "./summary"

/** The welcome email's link lasts a week: a new partner may not read it right away. */
const WELCOME_LINK_TTL = 7 * DAY_MS

interface BalanceRow {
  partner_id: number
  currency: string
  held: number
  payable: number
  paid: number
}

const NAV: [string, string][] = [
  ["/admin", "Partners"],
  ["/admin/payouts", "Payouts"],
  ["/admin/reversed", "Reversed"],
  ["/admin/unrecorded", "Not recorded"],
  ["/admin/test", "Test"],
  ["/admin/year", "By year"],
]

const render = (title: string, body: string) =>
  page(`${title} · Partners admin`, body, { nav: NAV, brand: "Partners admin" })

export async function handleAdmin(req: Request, env: Env): Promise<Response> {
  if (!env.DB || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return json({ error: "Not configured." }, 503)
  const admin = await accessEmail(req, env).catch((err) => {
    console.error("[admin] Access check failed:", (err as Error).message)
    return null
  })
  if (!admin) return new Response("Forbidden", { status: 403 })

  const url = new URL(req.url)
  const path = url.pathname.replace(/\/+$/, "") || "/"

  if (req.method === "GET") {
    const flash = banner(req, url)
    await rememberOrigin(env, url.origin)
    if (path === "/admin/unrecorded") return unrecordedPage(env)
    if (path === "/admin/test") return render("Test referrals", await testsPage(env))
    const tested = TEST_PATH.exec(path)?.[1]
    if (tested !== undefined) {
      const body = await testPage(env, tested)
      return body === null
        ? new Response("Not found", { status: 404 })
        : render(`Test ${productName(tested)}`, flash + body)
    }
    if (path === "/admin/year") return yearPage(env, url.searchParams.get("year"))
    if (path === "/admin/year.csv") return yearCsv(env, url.searchParams.get("year"))
    if (path === "/admin") return overview(env, flash)
    if (path === "/admin/payouts") return payoutsPage(env, flash)
    if (path === "/admin/payouts.csv")
      return paypalFile(env, url.searchParams.get("currency"), url.searchParams.get("at"))
    if (path === "/admin/reversed") return reversedPage(env, flash)
    const m = /^\/admin\/partners\/(\d+)$/.exec(path)
    if (m) return partnerPage(env, flash, Number(m[1]))
    return new Response("Not found", { status: 404 })
  }

  if (req.method === "POST") {
    // The Access cookie is sent with a form posted from another site, so require this origin.
    const field = await readForm(req, [url.origin])
    if (field instanceof Response) return field

    if (path === "/admin/partners") return addPartner(env, url.origin, field)
    if (path === "/admin/payouts") return payout(env, url.origin, field, admin)
    if (path === "/admin/payouts/file") return makePaypalFile(env, field("currency"))
    if (path === "/admin/payouts/forget") {
      await forgetFile(env, field("currency").toLowerCase(), field("at"))
      return back("/admin/payouts", "msg", "Forgot the file. Its balances can go in a new one.")
    }
    const tested = TEST_PATH.exec(path)?.[1]
    if (tested !== undefined) return testAction(env, tested, field("action"))
    const m = /^\/admin\/partners\/(\d+)\/(approve|decline|edit|code|status|rates|invite|confirm-paypal)$/.exec(path)
    if (m) return partnerAction(env, url.origin, Number(m[1]), m[2], field)
    return new Response("Not found", { status: 404 })
  }

  return new Response("Method not allowed", { status: 405 })
}

// ---- Pages ----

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

/** A partner row with REQUESTED_CLASH: whether an unapproved application's requested code is 'taken' or 'shared'. */
type Application = PartnerRow & { requested_clash: "taken" | "shared" | null }

/** Turned down, never approved. A partner disabled after approval has an approved_at. */
const isDeclined = (p: PartnerRow) => p.status === "disabled" && !p.approved_at

/**
 * The approve form for a pending or declined application. The code field is prefilled
 * with the requested code unless it is taken; a shared one is prefilled with a warning.
 */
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

async function overview(env: Env, flash: string): Promise<Response> {
  const db = env.DB!
  const [{ results: partners }, balances, untestedNote] = await Promise.all([
    db
      .prepare(
        `SELECT p.*, (SELECT code FROM codes WHERE partner_id = p.id AND disabled_at IS NULL) AS code, ${REQUESTED_CLASH}
         FROM partners p ORDER BY p.status = 'pending' DESC, p.name COLLATE NOCASE`,
      )
      .all<Application & { code: string | null }>(),
    balancesByPartner(env),
    untestedNotice(env),
  ])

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
  ])

  return render(
    "Partners",
    `${flash}${untestedNote}
<h1>Partners</h1>
<h2>Applications</h2>
${table(["Name", "Email", "Applied", "Notes", ""], pendingRows)}
<h2>Partners</h2>
${table(["Name", "Code", "Status", "Held", "Payable", "Paid out"], partnerRows, [3, 4, 5])}
<h2>Add a partner</h2>
<form class="stack" method="post" action="/admin/partners">
  <input name="name" placeholder="Name" required>
  <input name="email" type="email" placeholder="Email (login and contact)" required>
  <input name="paypal_email" type="email" placeholder="PayPal email (optional)">
  <input name="code" placeholder="Code, e.g. SARAH" required pattern="${CODE_PATTERN}">
  <button>Add as active partner</button>
</form>`,
  )
}

const commissionCells = (c: CommissionRow): string[] => [
  esc(day(c.paid_at)),
  esc(productName(c.product)),
  esc(c.plan) + (c.parent_id ? ` <span class="muted">(on ${esc(c.parent_id)})</span>` : ""),
  money(c.amount_cents, c.currency),
  `<span class="state-${esc(c.state)}">${esc(stateLabel(c))}</span>`,
  `<code>${esc(c.id)}</code>`,
  `<code>${esc(c.customer_ref ?? "")}</code>`,
]

/** The emails the edit form showed. If they differ on save, the partner changed one since. */
const shownTo = (p: Pick<PartnerRow, "email" | "paypal_email">) => `${p.email} ${p.paypal_email ?? ""}`.trim()

const NOTES: Record<string, string> = {
  self_referral: "Customer email matches the partner's email or PayPal email.",
  outside_window: "Billed after the commission window, which starts at the customer's first payment.",
}

async function partnerPage(env: Env, flash: string, id: number): Promise<Response> {
  const db = env.DB!
  const [
    p,
    { results: codes },
    { results: commissions },
    { results: payouts },
    balanceMap,
    { results: rates },
    { results: currencies },
  ] = await Promise.all([
    db.prepare(`SELECT p.*, ${REQUESTED_CLASH} FROM partners p WHERE p.id = ?`).bind(id).first<Application>(),
    db
      .prepare("SELECT * FROM codes WHERE partner_id = ? ORDER BY created_at DESC")
      .bind(id)
      .all<{ code: string; created_at: string; disabled_at: string | null }>(),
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
    // Reversed sales count: a refund can arrive after the money was sent and before it was recorded.
    db
      .prepare("SELECT DISTINCT currency FROM commissions WHERE partner_id = ? AND parent_id IS NULL ORDER BY currency")
      .bind(id)
      .all<{ currency: string }>(),
  ])
  if (!p) return new Response("Not found", { status: 404 })
  const rateFields = Object.entries(program().products)
    .map(([product, config]) => {
      const own = rates.find((r) => r.product === product)
      return `<label>${esc(config.name)}
    <input name="${product}" value="${own ? percentNumber(own.rate_bps) : ""}" placeholder="${percentNumber(config.terms.rateBps)}" size="6" inputmode="decimal">%
    <span class="muted">program ${percent(config.terms.rateBps)}${own ? `; own rate since ${esc(day(own.set_at))}` : ""}</span></label>`
    })
    .join("")
  const balances = balanceMap.get(id)

  const codeRows = codes.map((c) => [
    `<code>${esc(c.code.toUpperCase())}</code>`,
    esc(day(c.created_at)),
    c.disabled_at ? `retired ${esc(day(c.disabled_at))}` : "live",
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
<h2>Rates</h2>
<form class="stack" method="post" action="/admin/partners/${p.id}/rates">
  ${rateFields}
  <span class="muted">Blank uses the program's rate. A change applies to payments recorded after it; recorded rows keep their rate.</span>
  <button>Save rates</button>
</form>
<h2>Codes</h2>
${table(["Code", "Created", "State"], codeRows)}
${
  p.status === "active"
    ? `<div><form class="inline" method="post" action="/admin/partners/${p.id}/code">
  <input name="code" placeholder="New code" required pattern="${CODE_PATTERN}" size="12">
  <button class="secondary">Retire live code and use this</button></form></div>`
    : ""
}
<h2>Commissions</h2>
${table(["Paid", "Product", "Plan", "Amount", "State", "Stripe id", "Customer"], commissions.map(commissionCells), [3])}
<h2>Payouts</h2>
${table(["Date", "Amount", "PayPal ref", "By", "Id"], payoutRows, [1])}
${
  currencies.length
    ? `<h3>Record a payment already sent</h3>
<p class="muted">For a payment the <a href="/admin/payouts">payouts page</a> no longer offers to record, because the balance changed after you sent it.
A payment from a PayPal file is recorded on the payouts page, not here.
Any difference from the payable balance carries over to the next payout.</p>
<form class="inline" method="post" action="/admin/payouts">
  <input type="hidden" name="partner_id" value="${p.id}"><input type="hidden" name="sent" value="1">
  <input name="amount" placeholder="Amount sent" required size="10" inputmode="decimal">
  <select name="currency">${currencies.map((c) => `<option value="${esc(c.currency)}">${esc(c.currency.toUpperCase())}</option>`).join("")}</select>
  <input name="paypal_ref" placeholder="Transaction id of this payment" required size="26">
  <button class="secondary">Record as sent</button></form>`
    : ""
}`,
  )
}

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
async function paypalFile(env: Env, asked: string | null, at: string | null): Promise<Response> {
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
async function makePaypalFile(env: Env, asked: string): Promise<Response> {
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

async function payoutsPage(env: Env, flash: string): Promise<Response> {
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

async function reversedPage(env: Env, flash: string): Promise<Response> {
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

async function unrecordedPage(env: Env): Promise<Response> {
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
a code an application that is still waiting asked for, or a sale that didn't say which product it was for. Fix the cause (add the code, approve the partner,
set the product on the sale in Stripe), then resend the sale's event from Stripe: it is recorded and leaves this list.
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

/** The years with a payout, newest first, and the one asked for: `asked` if it is a year, else the newest. */
async function payoutYear(env: Env, asked: string | null): Promise<{ years: string[]; year: string }> {
  const { results } = await env
    .DB!.prepare("SELECT DISTINCT substr(paid_at, 1, 4) AS year FROM payouts ORDER BY year DESC")
    .all<{ year: string }>()
  const years = results.map((r) => r.year)
  const year = asked && /^\d{4}$/.test(asked) ? asked : (years[0] ?? now().slice(0, 4))
  return { years, year }
}

/** What each partner was paid in a calendar year, by currency. A payout is in the year of its date in UTC. */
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

async function yearPage(env: Env, asked: string | null): Promise<Response> {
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

async function yearCsv(env: Env, asked: string | null): Promise<Response> {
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

// ---- Actions ----

/**
 * The shape is refused whether or not a test has the code yet: a later test could be given it, and a sale with a
 * test's code is taken for the test's, even after the test ends.
 */
const TEST_CODE_HELP =
  "Codes like test-ab12cd34ef are kept for test referrals, so that one can't be a partner's. Choose another."

async function addPartner(env: Env, origin: string, field: (k: string) => string): Promise<Response> {
  const fields = partnerFields(field)
  if (!fields) return back("/admin", "err", PARTNER_FIELDS_HELP)
  const { name, email, paypal } = fields
  const code = normalizeCode(field("code"))
  if (!code) return back("/admin", "err", CODE_HELP)
  if (maybeTestCode(code)) return back("/admin", "err", TEST_CODE_HELP)
  const db = env.DB!
  const stamp = now()
  let id: number
  try {
    const [inserted] = await db.batch<{ id: number }>([
      db
        .prepare(
          "INSERT INTO partners (name, email, paypal_email, status, created_at, approved_at) VALUES (?, ?, ?, 'active', ?, ?) RETURNING id",
        )
        .bind(name, email, paypal, stamp, stamp),
      db
        .prepare("INSERT INTO codes (code, partner_id, created_at) SELECT ?, id, ? FROM partners WHERE email = ?")
        .bind(code, stamp, email),
    ])
    id = inserted.results[0].id
  } catch (err) {
    if (isUniqueViolation(err)) return back("/admin", "err", "That email or code is already taken.")
    throw err
  }
  const sent = await sendWelcome(env, origin, { id, name, email }, code)
  return back("/admin", sent ? "msg" : "err", `Added ${name} with code ${code.toUpperCase()}.${welcomeNote(sent)}`)
}

/**
 * Sends the welcome email with a new 7-day sign-in link. Returns false instead of
 * throwing: on approval it runs after the commit, and the admin should be told the
 * welcome failed, not shown an error page. After a successful send, earlier welcome
 * links are voided, because a resend often means the last one went to a wrong address.
 */
async function sendWelcome(
  env: Env,
  origin: string,
  p: Pick<PartnerRow, "id" | "name" | "email">,
  code: string,
): Promise<boolean> {
  try {
    const result = await sendLoginLink(
      env,
      { id: p.id, email: p.email, session: null },
      origin,
      WELCOME_LINK_TTL,
      { purpose: "welcome" },
      (link) => welcomeEmail(p.email, p.name, code, link, env.ADMIN_EMAIL),
    )
    if (!result) console.error(`[admin] no welcome link for partner ${p.id}: their email or status changed meanwhile`)
    if (!result?.sent) return false
    await env
      .DB!.prepare("DELETE FROM login_links WHERE partner_id = ? AND purpose = 'welcome' AND token_hash <> ?")
      .bind(p.id, result.hash)
      .run()
      .catch((err) => console.error("[admin] voiding welcome links failed:", (err as Error).message))
    return true
  } catch (err) {
    console.error("[admin] welcome link failed:", (err as Error).message)
    return false
  }
}

const welcomeNote = (sent: boolean) =>
  sent ? " Welcome email sent." : " The welcome email failed; use Resend welcome on their page."

/** A percentage like "25" or "22.5" as basis points. "" is null (use the program's rate); undefined is invalid. */
function parseRate(value: string): number | null | undefined {
  if (value === "") return null
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(value)) return undefined
  const bps = Math.round(Number(value) * 100)
  return bps <= 10_000 ? bps : undefined
}

async function partnerAction(
  env: Env,
  origin: string,
  id: number,
  action: string,
  field: (k: string) => string,
): Promise<Response> {
  const db = env.DB!
  const here = `/admin/partners/${id}`
  const p = await db.prepare("SELECT * FROM partners WHERE id = ?").bind(id).first<PartnerRow>()
  if (!p) return new Response("Not found", { status: 404 })
  const stamp = now()

  switch (action) {
    case "approve": {
      if (p.status !== "pending" && !isDeclined(p))
        return back(here, "err", "Only a pending or declined application can be approved.")
      const code = normalizeCode(field("code"))
      if (!code) return back(here, "err", CODE_HELP)
      if (maybeTestCode(code)) return back(here, "err", TEST_CODE_HELP)
      let approved: number
      try {
        const [update] = await db.batch([
          db
            .prepare(
              "UPDATE partners SET status = 'active', approved_at = ? WHERE id = ? AND status = ? AND approved_at IS NULL",
            )
            .bind(stamp, id, p.status),
          // Inserts only if this request did the approving, so a double submit adds no code.
          db
            .prepare(
              "INSERT INTO codes (code, partner_id, created_at) SELECT ?1, id, ?2 FROM partners WHERE id = ?3 AND approved_at = ?2",
            )
            .bind(code, stamp, id),
        ])
        approved = update.meta.changes
      } catch (err) {
        if (isUniqueViolation(err)) return back(here, "err", `The code ${code.toUpperCase()} is taken.`)
        throw err
      }
      // Another request approved it between our read and this write; its code stands.
      if (approved === 0) return back(here, "err", "Already approved by another request; check the code shown here.")
      const sent = await sendWelcome(env, origin, p, code)
      return back(
        "/admin",
        sent ? "msg" : "err",
        `Approved ${p.name} with code ${code.toUpperCase()}.${welcomeNote(sent)}`,
      )
    }
    case "decline": {
      if (p.status !== "pending") return back(here, "err", "Only a pending application can be declined.")
      const { meta } = await db
        .prepare(
          "UPDATE partners SET status = 'disabled', notes = trim(coalesce(notes, '') || char(10) || ?, ' ' || char(10)) WHERE id = ? AND status = 'pending'",
        )
        .bind(`Declined ${day(stamp)}.`, id)
        .run()
      // Another request approved or declined it between our read and this write.
      if (meta.changes === 0) return back(here, "err", "Already handled by another request.")
      return back("/admin", "msg", `Declined ${p.name}.`)
    }
    case "edit": {
      const fields = partnerFields(field)
      if (!fields) return back(here, "err", PARTNER_FIELDS_HELP)
      const { name, email, paypal } = fields
      // The form carries the emails its page showed. If the partner has changed
      // one since, saving would put the old one back, so the admin looks again.
      const stale = "Their email or PayPal email changed after this page loaded. Check the details and save again."
      const shown = field("shown")
      if (shown && shown !== shownTo(p)) return back(here, "err", stale)
      const emailChanged = email !== p.email
      try {
        const [saved] = await db.batch([
          // A PayPal address the admin sets ends any hold a portal change started.
          // Saving the same address (with a new note or name) leaves the hold.
          db
            .prepare(
              `UPDATE partners SET name = ?1, email = ?2, paypal_email = ?3, notes = ?4,
               paypal_changed_at = CASE WHEN ?6 THEN NULL ELSE paypal_changed_at END,
               paypal_previous_email = CASE WHEN ?6 THEN NULL ELSE paypal_previous_email END
             WHERE id = ?5 AND email = ?7 AND paypal_email IS ?8`,
            )
            .bind(
              name,
              email,
              paypal,
              field("notes") || null,
              id,
              paypal !== p.paypal_email ? 1 : 0,
              p.email,
              p.paypal_email,
            ),
          // A new email often means the old mailbox was lost or taken over, so
          // revoke the access it gave: sessions, links, and feed tokens made from it.
          ...(emailChanged ? revokeAccess(db, id, { feedAt: stamp }) : []),
        ])
        // Changed between our read and this write. Any revocation still ran, which errs on the safe side.
        if (saved!.meta.changes === 0) return back(here, "err", stale)
      } catch (err) {
        if (isUniqueViolation(err)) return back(here, "err", "Another partner has that email.")
        throw err
      }
      return back(
        here,
        "msg",
        emailChanged
          ? "Saved. The new email applies at once; their sessions, sign-in links, feed tokens and connected sites were revoked, so they sign in afresh with it and set those up again."
          : "Saved.",
      )
    }
    case "code": {
      if (p.status !== "active") return back(here, "err", "Only an active partner can get a new code.")
      const code = normalizeCode(field("code"))
      if (!code) return back(here, "err", CODE_HELP)
      if (maybeTestCode(code)) return back(here, "err", TEST_CODE_HELP)
      try {
        await db.batch([
          db.prepare("UPDATE codes SET disabled_at = ? WHERE partner_id = ? AND disabled_at IS NULL").bind(stamp, id),
          db.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES (?, ?, ?)").bind(code, id, stamp),
        ])
      } catch (err) {
        if (isUniqueViolation(err)) return back(here, "err", `The code ${code.toUpperCase()} is taken.`)
        throw err
      }
      return back(here, "msg", `New code ${code.toUpperCase()}; the old one still credits sales that name it.`)
    }
    case "status": {
      const status = field("status")
      if (p.status === "pending" || (status !== "active" && status !== "disabled"))
        return back(here, "err", "Not a valid change.")
      // A declined application is also 'disabled' but has no code; re-enabling it would skip approval.
      if (status === "active" && !p.approved_at)
        return back(
          here,
          "err",
          "This application was declined and never approved, so it can't be re-enabled. Approve it with a code instead.",
        )
      await db.batch([
        db.prepare("UPDATE partners SET status = ? WHERE id = ?").bind(status, id),
        // Disabling ends portal and feed access for good: re-enabling must not revive an old session or token.
        ...(status === "disabled" ? revokeAccess(db, id, { feedAt: stamp }) : []),
      ])
      return back(
        here,
        "msg",
        status === "active"
          ? "Re-enabled. They sign in afresh, and set up any feed token or connected site again."
          : "Disabled. Their sessions, feed tokens and connected sites are revoked, and new sales naming their codes are ignored.",
      )
    }
    case "rates": {
      // Every configured product, unlisted ones included: their sales still earn.
      const rates = productIds().map((product) => ({ product, bps: parseRate(field(product)) }))
      if (rates.some((r) => r.bps === undefined))
        return back(here, "err", "A rate is a percentage from 0 to 100, like 25 or 22.5, or blank.")
      await db.batch(
        rates.map(({ product, bps }) =>
          bps === null
            ? db.prepare("DELETE FROM partner_rates WHERE partner_id = ? AND product = ?").bind(id, product)
            : db
                .prepare(
                  `INSERT INTO partner_rates (partner_id, product, rate_bps, set_at) VALUES (?1, ?2, ?3, ?4)
               ON CONFLICT (partner_id, product) DO UPDATE SET rate_bps = excluded.rate_bps, set_at = excluded.set_at
               WHERE partner_rates.rate_bps <> excluded.rate_bps`,
                )
                .bind(id, product, bps, stamp),
        ),
      )
      return back(here, "msg", "Rates saved. They apply to payments recorded from now on.")
    }
    case "confirm-paypal": {
      // The form carries the address the admin saw, so a newer portal change isn't confirmed unseen.
      const { meta } = await db
        .prepare(
          "UPDATE partners SET paypal_changed_at = NULL, paypal_previous_email = NULL WHERE id = ? AND paypal_email IS ?",
        )
        .bind(id, field("paypal_email") || null)
        .run()
      return meta.changes > 0
        ? back(here, "msg", "PayPal email confirmed; payouts to it are no longer held.")
        : back(here, "err", "The PayPal email changed again since the page loaded. Check it and confirm again.")
    }
    case "invite": {
      if (p.status !== "active") return back(here, "err", "Only an active partner can sign in.")
      const code = await liveCode(env, id)
      if (!code) return back(here, "err", "Give them a code first.")
      return (await sendWelcome(env, origin, p, code))
        ? back(here, "msg", `Welcome email sent to ${p.email}.`)
        : back(here, "err", "The welcome email couldn't be sent. Check EMAIL, EMAIL_FROM and the logs.")
    }
  }
  return new Response("Not found", { status: 404 })
}

async function payout(env: Env, origin: string, field: (k: string) => string, admin: string): Promise<Response> {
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
