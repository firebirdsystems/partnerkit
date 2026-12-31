/** Recording several payments at once: choose them, review them, then record them all or none. */

import { type Recorded, recordPayouts } from "../commissions"
import { canSend } from "../email"
import type { Env, ExecutionContext } from "../env"
import { back, day, esc, money, table } from "../html"
import { paypalHeldUntil } from "../partner-fields"
import { PAYPAL_FILE_ROWS, openFiles } from "../paypal-file"
import { sendPayoutEmails, unsentPayoutEmails } from "../payout-emails"
import { render } from "./layout"
import type { Field } from "./partner-actions"
import { type PayableRow, payableBalances, paysOut } from "./payouts"

export const BATCH_PATH = "/admin/payouts/batch"
const REF_MAX = 100
/**
 * Holds every payment of a full PayPal file, each with the longest reference: up to 9 bytes a
 * character once encoded, and 60 for the amount and the names of the fields.
 */
export const BATCH_FORM_BYTES = PAYPAL_FILE_ROWS * (REF_MAX * 9 + 60)

/** What the forms carry from one step to the next. */
interface Draft {
  currency: string
  /** When the PayPal file whose payments these are was made, or "" for balances. */
  fileAt: string
  paypal: boolean
  /** The last payout there was when the balances were listed, by rowid. Null if the form didn't say. */
  seen: number | null
  /** Made with the review, so recording the same review twice is one batch. */
  batch: string
  /** Names the whole batch. */
  ref: string
  /** The partners ticked, with the amount shown when they were. */
  picks: Map<number, number>
  /** A payment's own reference, in place of the batch's. */
  refs: Map<number, string>
}

/** One that can be ticked. */
interface Choice {
  id: number
  name: string
  email: string
  cents: number
  paypalEmail: string | null
  /** The balance now, which can differ from a file's payment. */
  balance: number
}

interface Listing {
  choices: Choice[]
  /** For the draft's `seen`. */
  last: number
}

/** The payments left in the file, or the balances that aren't in one. Null if the file is gone. */
async function listingFor(env: Env, draft: Draft): Promise<Listing | null> {
  // Read first, so that no payout is missed between the two.
  const row = await env.DB!.prepare("SELECT coalesce(MAX(rowid), 0) AS last FROM payouts").first<{ last: number }>()
  const choices = await choicesFor(env, draft)
  return choices && { choices, last: row!.last }
}

async function choicesFor(env: Env, { currency, fileAt }: Draft): Promise<Choice[] | null> {
  const [balances, files] = await Promise.all([payableBalances(env), openFiles(env)])
  const file = files.get(currency)
  const waiting = new Set(file?.waiting.map((w) => w.id))
  const here = balances.filter((b) => b.currency === currency)
  const choice = (b: PayableRow): Choice => ({
    id: b.id,
    name: b.name,
    email: b.email,
    cents: b.payable,
    paypalEmail: b.paypal_email,
    balance: b.payable,
  })
  if (!fileAt) return here.filter((b) => canRecord(b) && !waiting.has(b.id)).map(choice)
  if (file?.at !== fileAt) return null
  const { results } = await env
    .DB!.prepare("SELECT id, name, email FROM partners WHERE id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify([...waiting]))
    .all<{ id: number; name: string; email: string }>()
  const partners = new Map(results.map((p) => [p.id, p]))
  const current = new Map(here.map((b) => [b.id, b.payable]))
  return file.waiting.map((w) => ({
    ...partners.get(w.id)!,
    cents: w.cents,
    paypalEmail: w.email,
    balance: current.get(w.id) ?? 0,
  }))
}

/** A balance that is due, with no hold on its PayPal email. */
export const canRecord = (r: PayableRow) => paysOut(r) && !paypalHeldUntil(r.paypal_changed_at)

function readDraft(field: Field): Draft {
  const picks = new Map<number, number>()
  const refs = new Map<number, string>()
  for (const key of field.keys()) {
    const [, kind, id] = /^([pr])(\d+)$/.exec(key) ?? []
    if (kind === "p") picks.set(Number(id), Number(field(key)))
    if (kind === "r" && field(key)) refs.set(Number(id), field(key))
  }
  const fileAt = field("file_at")
  return {
    currency: field("currency").toLowerCase(),
    fileAt,
    paypal: !!fileAt || field("paid_with") !== "other",
    seen: /^\d+$/.test(field("seen")) ? Number(field("seen")) : null,
    batch: field("batch"),
    ref: field("ref"),
    picks,
    refs,
  }
}

/** Each payment has a reference of its own, so the batch's has the partner added. */
const refFor = (draft: Draft, id: number) => draft.refs.get(id) ?? (draft.ref && `${draft.ref}/partner-${id}`)

/** As SQLite's lower(), which the index on references uses: only A to Z. */
const fold = (ref: string) => ref.replace(/[A-Z]/g, (c) => c.toLowerCase())

const IN_FILE = "is in the open PayPal file now"

/** Why a balance that was ticked is no longer among the choices. */
async function whyGone(env: Env, draft: Draft): Promise<(id: number) => string> {
  if (draft.fileAt) return () => "is already recorded"
  const [balances, files] = await Promise.all([payableBalances(env), openFiles(env)])
  const waiting = new Set(files.get(draft.currency)?.waiting.map((w) => w.id))
  const byId = new Map(balances.filter((b) => b.currency === draft.currency).map((b) => [b.id, b]))
  return (id) => {
    const b = byId.get(id)
    if (waiting.has(id)) return IN_FILE
    if (!b) return "is gone now"
    if (!paysOut(b)) return `is ${money(b.payable, b.currency)} now, below the minimum`
    return "is on hold, as their PayPal email changed"
  }
}

/** The payouts recorded for those ticked since the balances were listed. */
async function paidSince(env: Env, { seen, currency, picks }: Draft) {
  const paid = new Map<number, { cents: number; ref: string }[]>()
  if (seen === null) return paid
  const { results } = await env
    .DB!.prepare(
      `SELECT partner_id AS id, amount_cents AS cents, paypal_ref AS ref FROM payouts
       WHERE rowid > ? AND currency = ? AND partner_id IN (SELECT value FROM json_each(?)) ORDER BY rowid`,
    )
    .bind(seen, currency, JSON.stringify([...picks.keys()]))
    .all<{ id: number; cents: number; ref: string }>()
  for (const { id, cents, ref } of results) paid.set(id, [...(paid.get(id) ?? []), { cents, ref }])
  return paid
}

/**
 * What to say of each ticked balance that isn't the one that was ticked. A balance of the same amount
 * is another one if the partner has been paid since.
 */
async function changes(env: Env, draft: Draft, choices: Choice[]): Promise<Map<number, string>> {
  const { currency, fileAt, picks } = draft
  const byId = new Map(choices.map((c) => [c.id, c]))
  const paid = fileAt ? new Map<number, never[]>() : await paidSince(env, draft)
  const changed = [...picks].filter(([id, cents]) => byId.get(id)?.cents !== cents || paid.has(id)).map(([id]) => id)
  if (!changed.length) return new Map()
  const [why, { results }] = await Promise.all([
    whyGone(env, draft),
    env
      .DB!.prepare("SELECT id, name FROM partners WHERE id IN (SELECT value FROM json_each(?)) ORDER BY name, id")
      .bind(JSON.stringify(changed))
      .all<{ id: number; name: string }>(),
  ])
  const say = ({ id, name }: { id: number; name: string }) => {
    if (fileAt) return `${name}'s payment ${why(id)}, so it isn't listed below.`
    const ticked = picks.get(id)!
    const was = money(ticked, currency)
    const now = byId.get(id)?.cents
    const since = paid.get(id) ?? []
    return [
      now === undefined
        ? `${name}'s balance ${why(id)}, so it isn't listed below.`
        : now === ticked
          ? `${name}'s balance is a new one of ${was}.`
          : `${name}'s balance is ${money(now, currency)} now, not ${was}.`,
      ...(since.length
        ? [
            `Recorded since you opened the page: ${since.map((p) => `${money(p.cents, currency)} as ${p.ref}`).join(", ")}.`,
          ]
        : []),
      ...(now === ticked
        ? ["Tick it again only if you have sent this as well."]
        : since.some((p) => p.cents === ticked)
          ? []
          : now === undefined && why(id) === IN_FILE
            ? [
                `If you sent ${was} with that file, record it with the file. If you sent it separately, record it on their page.`,
              ]
            : [`If you have already sent ${was}, record it on their page.`]),
    ].join(" ")
  }
  const said = new Map(results.map((p) => [p.id, say(p)]))
  for (const id of changed) if (!said.has(id)) said.set(id, `There is no partner ${id}.`)
  return said
}

/** Why these can't be recorded, or nothing if they can. */
async function problems(env: Env, draft: Draft, choices: Choice[], changed: Map<number, string>): Promise<string[]> {
  if (!draft.picks.size) return ["Tick the payments you have made."]
  const found = [...changed.values()]
  const refs = new Map<string, string>()
  let unnamed = 0
  for (const c of choices.filter((c) => draft.picks.has(c.id))) {
    if (draft.paypal && !c.paypalEmail) found.push(`${c.name} has no PayPal email.`)
    const ref = refFor(draft, c.id)
    if (!ref) unnamed++
    else if (ref.length > REF_MAX) found.push(`The reference for ${c.name} is too long.`)
    else {
      const other = refs.get(fold(ref))
      if (other !== undefined) found.push(`${other} and ${c.name} have the same reference, ${ref}.`)
      refs.set(fold(ref), c.name)
    }
  }
  // Likely a payment that was made, and not ticked by mistake.
  for (const c of choices.filter((c) => draft.refs.has(c.id) && !draft.picks.has(c.id)))
    found.push(`${c.name} has a reference but isn't ticked. Tick them, or clear the reference.`)
  if (unnamed) found.push("Give a reference for them all, or one for each payment.")
  const { results: used } = await env
    .DB!.prepare(
      "SELECT lower(paypal_ref) AS ref FROM payouts WHERE lower(paypal_ref) IN (SELECT value FROM json_each(?))",
    )
    .bind(JSON.stringify([...refs.keys()]))
    .all<{ ref: string }>()
  for (const { ref } of used)
    found.push(`The reference for ${refs.get(ref)}, ${ref}, is already recorded for a payout.`)
  return found
}

/** True when the button was pressed twice. */
const alreadyRecorded = async (env: Env, { batch }: Draft): Promise<boolean> =>
  !!(await env.DB!.prepare("SELECT 1 AS yes FROM payout_batches WHERE id = ?").bind(batch).first())

/** The list again, with what changed or is wrong, and without a tick on what isn't as it was. */
async function chooseAgain(
  env: Env,
  draft: Draft,
  listing: Listing,
  step: string,
  otherwise = "",
): Promise<Response | null> {
  const { choices, last } = listing
  const changed = await changes(env, draft, choices)
  const errors = step === "edit" ? [...changed.values()] : await problems(env, draft, choices, changed)
  if (!errors.length && otherwise) errors.push(otherwise)
  if (!errors.length && step !== "edit") return null
  const picks = new Map([...draft.picks].filter(([id]) => !changed.has(id)))
  return choosePage({ ...draft, picks, seen: last }, choices, errors)
}

const hidden = (name: string, value: string | number) => `<input type="hidden" name="${name}" value="${esc(value)}">`

const listed = (errors: string[]) =>
  errors.length
    ? `<div class="msg err"><p>Nothing has been recorded.</p><ul>${errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul></div>`
    : ""

function choosePage(draft: Draft, choices: Choice[], errors: string[] = []): Response {
  const { currency, fileAt } = draft
  const code = currency.toUpperCase()
  const rows = choices.map((c) => {
    const amount = money(c.cents, currency)
    return [
      `<input type="checkbox" name="p${c.id}" value="${c.cents}" aria-label="${esc(`${c.name}, ${amount}`)}"${draft.picks.get(c.id) === c.cents ? " checked" : ""}>`,
      `<a href="/admin/partners/${c.id}">${esc(c.name)}</a> <span class="muted">${esc(c.email)}</span>`,
      amount,
      c.paypalEmail ? esc(c.paypalEmail) : `<span class="muted">none</span>`,
      `<input name="r${c.id}" value="${esc(draft.refs.get(c.id) ?? "")}" maxlength="${REF_MAX}" size="22" aria-label="${esc(`Own reference for ${c.name}`)}">`,
    ]
  })
  return render(
    `Record ${code} payments`,
    `<h1>Record ${esc(code)} payments</h1>
${listed(errors)}
<p class="muted">${
      fileAt
        ? `The payments in the PayPal file of ${esc(day(fileAt))} that aren't recorded yet. Untick any that failed, or that PayPal shows as unclaimed: it returns those after 30 days, and a recorded payout can't be undone.`
        : "Tick the payments you have made, however you sent them. Balances below the minimum, on hold, or in an open PayPal file aren't here."
    }</p>
${
  rows.length
    ? `<form method="post" action="${BATCH_PATH}">${hidden("currency", currency)}${hidden("file_at", fileAt)}${hidden("seen", draft.seen ?? "")}
<p>${
        fileAt
          ? ""
          : `<label>Paid with <select name="paid_with"><option value="paypal">PayPal</option><option value="other"${draft.paypal ? "" : " selected"}>Another way</option></select></label>
`
      }<label>Reference <input name="ref" value="${esc(draft.ref)}" maxlength="80" size="28" placeholder="${fileAt ? "PayPal's batch id" : "Wise, March"}"></label></p>
<p class="muted">Partners see the reference, with their number after it, such as /partner-12. To give a payment one of its own, such as its transaction id, type it in its row.</p>
${table(["Paid", "Partner", "Amount", "PayPal", "Own reference"], rows, [2])}
<p><button name="step" value="review">Review</button></p></form>`
    : `<p class="muted">None.</p>`
}
<p><a href="/admin/payouts">Back to payouts</a></p>`,
  )
}

function reviewPage(draft: Draft, choices: Choice[]): Response {
  const { currency, fileAt } = draft
  const picked = choices.filter((c) => draft.picks.has(c.id))
  const n = picked.length
  const total = money(
    picked.reduce((sum, c) => sum + c.cents, 0),
    currency,
  )
  const them = n === 1 ? "1 payment" : `${n} payments`
  const rows = picked.map((c) => [
    `${esc(c.name)} <span class="muted">${esc(c.email)}</span>`,
    `${money(c.cents, currency)}${c.balance === c.cents ? "" : ` <span class="muted">(the balance is ${money(c.balance, currency)} now; the difference goes to their next payout)</span>`}`,
    esc(refFor(draft, c.id)),
  ])
  return render(
    "Review payments",
    `<h1>Record ${them}, ${total}?</h1>
<p>${draft.paypal ? "Paid with PayPal." : "Not paid with PayPal."} Check that each one was sent: a recorded payout can't be undone. Each partner is emailed.</p>
${table(["Partner", "Amount", "Reference"], rows, [1])}
<form method="post" action="${BATCH_PATH}">${hidden("currency", currency)}${hidden("file_at", fileAt)}${hidden("paid_with", draft.paypal ? "paypal" : "other")}${hidden("ref", draft.ref)}${hidden("seen", draft.seen ?? "")}${hidden("batch", crypto.randomUUID())}
${picked.map((c) => hidden(`p${c.id}`, c.cents) + (draft.refs.has(c.id) ? hidden(`r${c.id}`, draft.refs.get(c.id)!) : "")).join("\n")}
<p><button name="step" value="record">Record ${them}</button> <button class="secondary" name="step" value="edit">Go back</button></p></form>`,
  )
}

const FILE_GONE = "That PayPal file has no payments left to record, or was forgotten."

export async function batchPage(env: Env, query: URLSearchParams): Promise<Response> {
  const draft: Draft = {
    currency: (query.get("currency") ?? "").toLowerCase(),
    fileAt: query.get("file") ?? "",
    paypal: true,
    seen: null,
    batch: "",
    ref: "",
    picks: new Map(),
    refs: new Map(),
  }
  const listing = await listingFor(env, draft)
  if (!listing) return back("/admin/payouts", "err", FILE_GONE)
  const { choices, last } = listing
  draft.seen = last
  // The file was made to be paid whole. A balance may not have been paid at all.
  if (draft.fileAt) draft.picks = new Map(choices.map((c) => [c.id, c.cents]))
  return choosePage(draft, choices)
}

/** Records a reviewed batch, or answers with why it couldn't. */
async function record(env: Env, draft: Draft, admin: string): Promise<Recorded[] | Response> {
  const listing = await listingFor(env, draft)
  if (!listing) return back("/admin/payouts", "err", FILE_GONE)
  const refusal = await chooseAgain(env, draft, listing, "record")
  if (refusal) return refusal
  // A form that didn't say is held to what was just checked.
  draft.seen ??= listing.last
  const payments = [...draft.picks].map(([partnerId, cents]) => ({ partnerId, cents, ref: refFor(draft, partnerId) }))
  const recorded = await recordPayouts(env, payments, {
    currency: draft.currency,
    createdBy: admin,
    // The file's payments have gone at its amounts, whatever the balances are now.
    sent: !!draft.fileAt,
    fileAt: draft.fileAt || null,
    // The file's payments are its own, whatever else was paid.
    seen: draft.fileAt ? null : draft.seen,
    batch: draft.batch,
    email: canSend(env) ? { paypal: draft.paypal } : null,
  })
  if (Array.isArray(recorded)) return recorded
  // Something changed in the moment since it was checked.
  const latest = await listingFor(env, draft)
  if (!latest) return back("/admin/payouts", "err", FILE_GONE)
  return (await chooseAgain(env, draft, latest, "record", "Something changed as they were recorded. Try again."))!
}

export async function batchAction(env: Env, ctx: ExecutionContext, admin: string, field: Field): Promise<Response> {
  const draft = readDraft(field)
  const step = field("step")
  const already = () => back("/admin/payouts", "msg", "Those payments are already recorded.")
  if (step !== "record" || !draft.batch) {
    // "Go back", on a review that the browser went back to.
    if (draft.batch && (await alreadyRecorded(env, draft))) return already()
    const listing = await listingFor(env, draft)
    if (!listing) return back("/admin/payouts", "err", FILE_GONE)
    return (await chooseAgain(env, draft, listing, step)) ?? reviewPage(draft, listing.choices)
  }

  const recorded = await record(env, draft, admin)
  if (!Array.isArray(recorded)) {
    // Asked last, as the other press of the button may have recorded them at any moment until now.
    if (await alreadyRecorded(env, draft)) return already()
    return recorded
  }
  const total = money(
    recorded.reduce((sum, r) => sum + r.amountCents, 0),
    draft.currency,
  )
  const text = `Recorded ${recorded.length} payout${recorded.length === 1 ? "" : "s"}, ${total}.`
  if (!canSend(env)) return back("/admin/payouts", "msg", `${text} Email isn't set up, so the partners weren't told.`)
  return sendEmails(env, ctx, text)
}

/** Sends the next emails before answering, and carries on if the admin closes the page meanwhile. */
export async function sendEmails(env: Env, ctx: ExecutionContext, text: string): Promise<Response> {
  const run = sendPayoutEmails(env).catch((err) => {
    // The payouts are recorded all the same, and the emails still wait.
    console.error("[payout emails] failed:", (err as Error).message)
    return 0
  })
  ctx.waitUntil(run)
  await run
  const { waiting, failed } = await unsentPayoutEmails(env)
  const left =
    waiting || failed.length ? " Some emails to partners haven't gone: see below." : " The partners were emailed."
  return back("/admin/payouts", "msg", text + left)
}
