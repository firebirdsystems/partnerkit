/**
 * POST /apply: creates a pending partner and emails the admin. The form is on the company's site,
 * so the Origin must be that site's. An email already on file gets the same answer, so the form
 * can't reveal who is a partner.
 */

import { acceptOnApplication } from "./agreement"
import { program, programPath, thanksPath } from "./config"
import { applicationEmail, sendEmail, type ExistingApplication } from "./email"
import { normalizeCode } from "./codes"
import { siteUrl, type Env, type ExecutionContext } from "./env"
import { underRateLimit, runAfterResponse, clientIp, json, readForm } from "./http"
import { PARTNER_FIELDS_HELP, partnerFields } from "./partner-fields"
import { now } from "./time"
import { errorPage, redirect } from "./html"
import { REQUESTED_CLASH } from "./partner-data"
import { checkTurnstile } from "./turnstile"

const MAX_ABOUT = 2000
// Longer than any code, so the admin can still read an invalid one.
const MAX_TYPED_CODE = 100

export async function handleApply(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (!env.DB) return json({ error: "Not configured." }, 503)
  // Accept the site's bare domain and its www form.
  const site = siteUrl(env, "")
  const { protocol, host } = new URL(site)
  const origins = [site, `${protocol}//${host.startsWith("www.") ? host.slice(4) : `www.${host}`}`]
  const field = await readForm(req, origins)
  if (field instanceof Response) return field
  if (!(await underRateLimit(env.APPLY_LIMITER, `ip:${clientIp(req)}`))) {
    return problem(env, "Too many applications from your network just now. Please try again in a few minutes.", 429)
  }

  const thanks = redirect(siteUrl(env, thanksPath()))
  // Only bots fill the hidden honeypot field. They get the thank-you and nothing else.
  if (field("company_url")) return thanks

  const fields = partnerFields(field)
  if (!fields) return problem(env, PARTNER_FIELDS_HELP, 400)
  const { name, email, paypal } = fields
  const agreement = program().agreement
  if (agreement && field("agreement") !== agreement.version)
    return problem(
      env,
      "Please agree to the partner terms to apply. If you did, they have changed since the page loaded: go back, reload it and try again.",
      400,
    )
  // Last, because a token works once: a mistake above shouldn't use it up.
  if (env.TURNSTILE_SECRET) {
    const checked = await checkTurnstile(
      env.TURNSTILE_SECRET,
      { token: field("cf-turnstile-response"), email, ip: req.headers.get("CF-Connecting-IP") },
      origins.map((o) => new URL(o).hostname),
    )
    if (checked === "missing")
      return problem(
        env,
        "The check that you aren't a bot hadn't finished. Use your browser's Back button, wait for it to finish and send the form again. If you see no check there, something may be blocking challenges.cloudflare.com, such as an ad blocker.",
        403,
      )
    if (checked === "refused")
      return problem(
        env,
        "We couldn't confirm that you aren't a bot. Go back, reload the form, wait for its check to finish and send it again.",
        403,
      )
    if (checked === "unavailable")
      return problem(
        env,
        "We couldn't run the check that keeps bots out, so your application wasn't sent. Please try again in a few minutes.",
        503,
      )
  }
  // A browser counts a line break as one character for maxlength, but sends two.
  const about = field("about").replace(/\r\n/g, "\n").slice(0, MAX_ABOUT)
  // Only a hint for the admin. An invalid code isn't stored, but the email shows what was typed.
  const typedCode = field("code").replace(/\s+/g, " ").trim().slice(0, MAX_TYPED_CODE)
  const requestedCode = normalizeCode(typedCode)

  const stamp = now()
  const insert = env.DB.prepare(
    `INSERT INTO partners (name, email, paypal_email, status, notes, requested_code, created_at) VALUES (?, ?, ?, 'pending', ?, ?, ?)
       ON CONFLICT (email) DO NOTHING`,
  ).bind(name, email, paypal, about ? `Application: ${about}` : null, requestedCode, stamp)
  // Together, so no application is stored without its acceptance.
  const [{ meta }] = await env.DB.batch([
    insert,
    ...(agreement ? [acceptOnApplication(env.DB, agreement, email, stamp)] : []),
  ])

  // Sent after the response either way, so timing doesn't show whether the email was on file.
  const adminEmail = env.ADMIN_EMAIL
  if (adminEmail) {
    const db = env.DB
    const admin = `${new URL(req.url).origin}/admin`
    const application = { name, email, about, typedCode, requestedCode }
    runAfterResponse(ctx, "[apply] admin notice", async () => {
      if (meta.changes > 0) return sendEmail(env, applicationEmail(adminEmail, application, admin))
      // A repeat stores nothing, so the email shows the code already on file.
      const existing = await db
        .prepare(`SELECT p.id, p.status, p.requested_code, ${REQUESTED_CLASH} FROM partners p WHERE p.email = ?`)
        .bind(email)
        .first<{ id: number } & ExistingApplication>()
      return sendEmail(
        env,
        applicationEmail(
          adminEmail,
          application,
          existing ? `${admin}/partners/${existing.id}` : admin,
          existing ?? { status: "unknown", requested_code: null, requested_clash: null },
        ),
      )
    })
  }
  return thanks
}

const problem = (env: Env, message: string, status: number) =>
  errorPage(
    "Partner application",
    message,
    { href: siteUrl(env, `${programPath()}#apply`), label: "Back to the form" },
    status,
  )
