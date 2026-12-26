/**
 * Partners' acceptance of the program's own terms (the config's `agreement`). An application must
 * accept them, and the portal asks a partner who hasn't accepted the current version. Asking blocks
 * nothing: a partner can always see what they earned.
 */

import { program } from "./config"
import type { D1Database, D1PreparedStatement } from "./d1"
import type { Env } from "./env"
import { back, day, esc, table } from "./html"
import { type SessionPartner, liveSession } from "./partner-data"
import { now } from "./time"

export interface Acceptance {
  version: string
  url: string
  email: string
  accepted_at: string
  accepted_in: "application" | "portal"
}

const termsLink = (url: string, text: string) =>
  `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(text)}</a>`

/** What a partner has accepted, newest first. Empty if the config has no agreement. */
export async function acceptances(env: Env, partnerId: number): Promise<Acceptance[]> {
  if (!program().agreement) return []
  const { results } = await env
    .DB!.prepare(
      "SELECT version, url, email, accepted_at, accepted_in FROM agreements WHERE partner_id = ? ORDER BY accepted_at DESC, version",
    )
    .bind(partnerId)
    .all<Acceptance>()
  return results
}

/** The application form's checkbox. Its value is the version, so the form says which one was shown. */
export function agreementField(): string {
  const agreement = program().agreement
  if (!agreement) return ""
  return `
  <label><input type="checkbox" name="agreement" value="${esc(agreement.version)}" required> I agree to the ${termsLink(agreement.url, "partner terms")}</label>`
}

/**
 * Records the acceptance on the application stored with this email at `stamp`. An email already on
 * file has another created_at, so a stranger can't accept for that partner.
 */
export const acceptOnApplication = (
  db: D1Database,
  agreement: { version: string; url: string },
  email: string,
  stamp: string,
): D1PreparedStatement =>
  db
    .prepare(
      `INSERT INTO agreements (partner_id, version, url, email, accepted_at, accepted_in)
       SELECT id, ?1, ?2, email, ?4, 'application' FROM partners WHERE email = ?3 AND created_at = ?4 AND status = 'pending'
       ON CONFLICT DO NOTHING`,
    )
    .bind(agreement.version, agreement.url, email, stamp)

/** Asks the partner to accept the current version. Empty if they have, or there is none. */
export async function agreementNotice(env: Env, partner: SessionPartner): Promise<string> {
  const agreement = program().agreement
  if (!agreement) return ""
  const accepted = await acceptances(env, partner.id)
  if (accepted.some((a) => a.version === agreement.version)) return ""
  return `<div class="msg"><p>${accepted.length ? "Our partner terms have changed." : "Please read and accept our partner terms."} ${termsLink(agreement.url, "Read the partner terms")} <span class="muted">(version ${esc(agreement.version)})</span></p>
<form class="inline" method="post" action="/portal/agreement"><input type="hidden" name="version" value="${esc(agreement.version)}">
<label><input type="checkbox" name="agree" value="1" required> I agree to the partner terms</label> <button>Accept</button></form></div>`
}

export async function acceptInPortal(
  env: Env,
  partner: SessionPartner,
  field: (name: string) => string,
): Promise<Response> {
  const agreement = program().agreement
  if (!agreement) return back("/portal", "err", "There are no terms to accept.")
  if (field("version") !== agreement.version)
    return back("/portal", "err", "The partner terms changed after that page loaded. Please read the current ones.")
  if (field("agree") !== "1") return back("/portal", "err", "Tick the box to accept the partner terms.")
  const stamp = now()
  const { meta } = await env
    .DB!.prepare(
      `INSERT INTO agreements (partner_id, version, url, email, accepted_at, accepted_in)
       SELECT id, ?2, ?3, email, ?4, 'portal' FROM partners WHERE id = ?1 AND ${liveSession("?5", "?1", "?4")}
       ON CONFLICT DO NOTHING`,
    )
    .bind(partner.id, agreement.version, agreement.url, stamp, partner.session)
    .run()
  if (meta.changes === 0 && !(await acceptances(env, partner.id)).some((a) => a.version === agreement.version))
    // The session ended after this request was let in: answer as for any signed-out POST.
    return new Response("Forbidden", { status: 403 })
  return back("/portal", "msg", "Thanks. We've recorded that you accept the partner terms.")
}

/** The Account page's section: the current terms, and when the partner accepted them. */
export async function agreementSection(env: Env, partnerId: number): Promise<string> {
  const agreement = program().agreement
  if (!agreement) return ""
  const accepted = (await acceptances(env, partnerId)).find((a) => a.version === agreement.version)
  return `<h2>Partner terms</h2>
<p>${termsLink(agreement.url, "Read the partner terms")} <span class="muted">(version ${esc(agreement.version)}; ${accepted ? `you accepted them ${accepted.accepted_in === "application" ? "when you applied, " : ""}on ${esc(day(accepted.accepted_at))}` : "not accepted yet"})</span></p>
`
}

/** The admin's section on a partner's page: every version they accepted. */
export async function agreementRecord(env: Env, partnerId: number): Promise<string> {
  const agreement = program().agreement
  if (!agreement) return ""
  const accepted = await acceptances(env, partnerId)
  return `<h2>Partner terms</h2>
${accepted.some((a) => a.version === agreement.version) ? "" : `<p>They haven't accepted the current version, ${esc(agreement.version)}. The portal asks them to.</p>\n`}${table(
    ["Version", "Accepted", "In", "Email then", "Terms"],
    accepted.map((a) => [
      esc(a.version),
      esc(a.accepted_at),
      a.accepted_in === "application" ? "their application" : "the portal",
      esc(a.email),
      termsLink(a.url, a.url),
    ]),
  )}
`
}
