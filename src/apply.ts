/**
 * POST /apply: the application form on the program page. Creates a pending
 * partner and emails the admin. It is a plain cross-site form post, so the
 * Origin must be the site's. An email already on file gets the same thank-you
 * just as fast, so the form can't reveal who is a partner.
 */

import { programPath, thanksPath } from "./config"
import { applicationEmail, sendEmail, type ExistingApplication } from "./email"
import { normalizeCode } from "./codes"
import { siteUrl, type Env, type ExecutionContext } from "./env"
import { underRateLimit, runAfterResponse, clientIp, json, readForm } from "./http"
import { PARTNER_FIELDS_HELP, partnerFields } from "./partner-fields"
import { now } from "./time"
import { errorPage, redirect } from "./html"
import { REQUESTED_CLASH } from "./partner-data"

const MAX_ABOUT = 2000
// Longer than any code, so the admin can still read an invalid one.
const MAX_TYPED_CODE = 100

export async function handleApply(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (!env.DB) return json({ error: "Not configured." }, 503)
  // Accept the site's bare domain and its www form.
  const site = siteUrl(env, "")
  const { protocol, host } = new URL(site)
  const field = await readForm(req, [site, `${protocol}//${host.startsWith("www.") ? host.slice(4) : `www.${host}`}`])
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
  const about = field("about").slice(0, MAX_ABOUT)
  // A hint for the admin, not a reservation. An invalid code isn't stored and
  // doesn't fail the application; the admin email still shows what was typed.
  const typedCode = field("code").replace(/\s+/g, " ").trim().slice(0, MAX_TYPED_CODE)
  const requestedCode = normalizeCode(typedCode)

  const { meta } = await env.DB.prepare(
    `INSERT INTO partners (name, email, paypal_email, status, notes, requested_code, created_at) VALUES (?, ?, ?, 'pending', ?, ?, ?)
       ON CONFLICT (email) DO NOTHING`,
  )
    .bind(name, email, paypal, about ? `Application: ${about}` : null, requestedCode, now())
    .run()

  // The admin is emailed either way, after the response, so neither the page
  // nor its timing shows whether the email was already on file.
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
