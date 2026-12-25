/** What the admin can do to a partner: add, approve, edit, disable and so on. */

import { CODE_HELP, normalizeCode } from "../codes"
import { productIds } from "../config"
import { isUniqueViolation, type D1Database } from "../d1"
import { welcomeEmail } from "../email"
import type { Env } from "../env"
import { back, day } from "../html"
import { type PartnerRow, liveCode, revokeAccess, sendLoginLink } from "../partner-data"
import { PARTNER_FIELDS_HELP, partnerFields } from "../partner-fields"
import { maybeTestCode } from "../test-referral"
import { DAY_MS, now } from "../time"
import { isDeclined, shownTo } from "./partners"

export type Field = (name: string) => string

/** The welcome email's link lasts a week: a new partner may not read it right away. */
const WELCOME_LINK_TTL = 7 * DAY_MS

/**
 * The shape is refused whether or not a test has the code yet: a later test could be given it, and a sale with a
 * test's code is taken for the test's, even after the test ends.
 */
const TEST_CODE_HELP =
  "Codes like test-ab12cd34ef are kept for test referrals, so that one can't be a partner's. Choose another."

export async function addPartner(env: Env, origin: string, field: Field): Promise<Response> {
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

interface ActionRequest {
  env: Env
  db: D1Database
  origin: string
  /** The partner as read before the action. */
  p: PartnerRow
  /** Their page, to go back to. */
  here: string
  stamp: string
  field: Field
}

async function approve({ env, db, origin, p, here, stamp, field }: ActionRequest): Promise<Response> {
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
        .bind(stamp, p.id, p.status),
      // Inserts only if this request did the approving, so a double submit adds no code.
      db
        .prepare(
          "INSERT INTO codes (code, partner_id, created_at) SELECT ?1, id, ?2 FROM partners WHERE id = ?3 AND approved_at = ?2",
        )
        .bind(code, stamp, p.id),
    ])
    approved = update.meta.changes
  } catch (err) {
    if (isUniqueViolation(err)) return back(here, "err", `The code ${code.toUpperCase()} is taken.`)
    throw err
  }
  // Another request approved it between our read and this write; its code stands.
  if (approved === 0) return back(here, "err", "Already approved by another request; check the code shown here.")
  const sent = await sendWelcome(env, origin, p, code)
  return back("/admin", sent ? "msg" : "err", `Approved ${p.name} with code ${code.toUpperCase()}.${welcomeNote(sent)}`)
}

async function decline({ db, p, here, stamp }: ActionRequest): Promise<Response> {
  if (p.status !== "pending") return back(here, "err", "Only a pending application can be declined.")
  const { meta } = await db
    .prepare(
      "UPDATE partners SET status = 'disabled', notes = trim(coalesce(notes, '') || char(10) || ?, ' ' || char(10)) WHERE id = ? AND status = 'pending'",
    )
    .bind(`Declined ${day(stamp)}.`, p.id)
    .run()
  // Another request approved or declined it between our read and this write.
  if (meta.changes === 0) return back(here, "err", "Already handled by another request.")
  return back("/admin", "msg", `Declined ${p.name}.`)
}

async function editPartner({ db, p, here, stamp, field }: ActionRequest): Promise<Response> {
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
          p.id,
          paypal !== p.paypal_email ? 1 : 0,
          p.email,
          p.paypal_email,
        ),
      // A new email often means the old mailbox was lost or taken over, so
      // revoke the access it gave: sessions, links, and feed tokens made from it.
      ...(emailChanged ? revokeAccess(db, p.id, { feedAt: stamp }) : []),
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

async function replaceCode({ db, p, here, stamp, field }: ActionRequest): Promise<Response> {
  if (p.status !== "active") return back(here, "err", "Only an active partner can get a new code.")
  const code = normalizeCode(field("code"))
  if (!code) return back(here, "err", CODE_HELP)
  if (maybeTestCode(code)) return back(here, "err", TEST_CODE_HELP)
  try {
    await db.batch([
      db.prepare("UPDATE codes SET disabled_at = ? WHERE partner_id = ? AND disabled_at IS NULL").bind(stamp, p.id),
      db.prepare("INSERT INTO codes (code, partner_id, created_at) VALUES (?, ?, ?)").bind(code, p.id, stamp),
    ])
  } catch (err) {
    if (isUniqueViolation(err)) return back(here, "err", `The code ${code.toUpperCase()} is taken.`)
    throw err
  }
  return back(here, "msg", `New code ${code.toUpperCase()}; the old one still credits sales that name it.`)
}

async function setStatus({ db, p, here, stamp, field }: ActionRequest): Promise<Response> {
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
    db.prepare("UPDATE partners SET status = ? WHERE id = ?").bind(status, p.id),
    // Disabling ends portal and feed access for good: re-enabling must not revive an old session or token.
    ...(status === "disabled" ? revokeAccess(db, p.id, { feedAt: stamp }) : []),
  ])
  return back(
    here,
    "msg",
    status === "active"
      ? "Re-enabled. They sign in afresh, and set up any feed token or connected site again."
      : "Disabled. Their sessions, feed tokens and connected sites are revoked, and new sales naming their codes are ignored.",
  )
}

async function setRates({ db, p, here, stamp, field }: ActionRequest): Promise<Response> {
  // Every configured product, unlisted ones included: their sales still earn.
  const rates = productIds().map((product) => ({ product, bps: parseRate(field(product)) }))
  if (rates.some((r) => r.bps === undefined))
    return back(here, "err", "A rate is a percentage from 0 to 100, like 25 or 22.5, or blank.")
  await db.batch(
    rates.map(({ product, bps }) =>
      bps === null
        ? db.prepare("DELETE FROM partner_rates WHERE partner_id = ? AND product = ?").bind(p.id, product)
        : db
            .prepare(
              `INSERT INTO partner_rates (partner_id, product, rate_bps, set_at) VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT (partner_id, product) DO UPDATE SET rate_bps = excluded.rate_bps, set_at = excluded.set_at
           WHERE partner_rates.rate_bps <> excluded.rate_bps`,
            )
            .bind(p.id, product, bps, stamp),
    ),
  )
  return back(here, "msg", "Rates saved. They apply to payments recorded from now on.")
}

async function confirmPaypal({ db, p, here, field }: ActionRequest): Promise<Response> {
  // The form carries the address the admin saw, so a newer portal change isn't confirmed unseen.
  const { meta } = await db
    .prepare(
      "UPDATE partners SET paypal_changed_at = NULL, paypal_previous_email = NULL WHERE id = ? AND paypal_email IS ?",
    )
    .bind(p.id, field("paypal_email") || null)
    .run()
  return meta.changes > 0
    ? back(here, "msg", "PayPal email confirmed; payouts to it are no longer held.")
    : back(here, "err", "The PayPal email changed again since the page loaded. Check it and confirm again.")
}

async function resendWelcome({ env, origin, p, here }: ActionRequest): Promise<Response> {
  if (p.status !== "active") return back(here, "err", "Only an active partner can sign in.")
  const code = await liveCode(env, p.id)
  if (!code) return back(here, "err", "Give them a code first.")
  return (await sendWelcome(env, origin, p, code))
    ? back(here, "msg", `Welcome email sent to ${p.email}.`)
    : back(here, "err", "The welcome email couldn't be sent. Check EMAIL, EMAIL_FROM and the logs.")
}

const ACTIONS = {
  approve,
  decline,
  edit: editPartner,
  code: replaceCode,
  status: setStatus,
  rates: setRates,
  "confirm-paypal": confirmPaypal,
  invite: resendWelcome,
}

export type PartnerAction = keyof typeof ACTIONS
export const PARTNER_ACTIONS = Object.keys(ACTIONS) as PartnerAction[]

/** Does what a form on the partner's page asks: POST /admin/partners/:id/<action>. */
export async function partnerAction(
  env: Env,
  origin: string,
  id: number,
  action: PartnerAction,
  field: Field,
): Promise<Response> {
  const db = env.DB!
  const p = await db.prepare("SELECT * FROM partners WHERE id = ?").bind(id).first<PartnerRow>()
  if (!p) return new Response("Not found", { status: 404 })
  return ACTIONS[action]({ env, db, origin, p, here: `/admin/partners/${id}`, stamp: now(), field })
}
