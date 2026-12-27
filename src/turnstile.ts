/**
 * Cloudflare Turnstile on the application form. Off unless TURNSTILE_SECRET is set. The built-in
 * program page shows the widget once TURNSTILE_SITEKEY is set. A form on the company's own site
 * carries the widget itself.
 */

import { program } from "./config"
import type { Env } from "./env"
import { esc } from "./html"
import { sha256Hex } from "./tokens"

const HOST = "https://challenges.cloudflare.com"
/** Ties a token to this form, so one from another form on the same site isn't accepted. docs/turnstile.md gives it to own forms. */
export const TURNSTILE_ACTION = "partner-application"
/** The longest token Cloudflare issues. */
const MAX_TOKEN = 2048
const TIMEOUT_MS = 10_000

/** What a page with the widget adds to its Content-Security-Policy. */
export const TURNSTILE_CSP = ` script-src ${HOST}; frame-src ${HOST};`

/** The widget, for inside the built-in page's form. Empty without a site key. */
export function turnstileWidget(env: Env): string {
  if (!env.TURNSTILE_SITEKEY) {
    if (env.TURNSTILE_SECRET)
      console.error(
        "[turnstile] TURNSTILE_SECRET is set without TURNSTILE_SITEKEY, so the program page has no widget and every application is refused",
      )
    return ""
  }
  return `
  <div class="cf-turnstile" data-sitekey="${esc(env.TURNSTILE_SITEKEY)}" data-action="${TURNSTILE_ACTION}" data-theme="${program().look?.scheme ?? "dark"}"></div>
  <noscript><p class="msg err">This form needs JavaScript, to check that you aren't a bot.</p></noscript>
  <script src="${HOST}/turnstile/v0/api.js" async defer></script>`
}

/** Siteverify's answer, as far as it is used here. */
interface Verdict {
  success?: unknown
  hostname?: unknown
  action?: unknown
  "error-codes"?: unknown
  metadata?: { result_with_testing_key?: unknown } | null
}

/** Error codes that mean the check itself failed, not the visitor. */
const NOT_THE_VISITOR = ["missing-input-secret", "invalid-input-secret", "bad-request", "internal-error"]

/** The same UUID for the same token and applicant. */
async function idempotencyKey(token: string, email: string): Promise<string> {
  const h = await sha256Hex(`${token} ${email}`)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}

/**
 * Checks the token the widget put in a form. "missing" is a form sent before the widget finished,
 * or without it. "unavailable" means Cloudflare couldn't be asked or the secret is wrong, which is
 * logged. A token works once, except for the same email again: a double click sends the form twice.
 */
export async function checkTurnstile(
  secret: string,
  form: { token: string; email: string; ip: string | null },
  hostnames: string[],
): Promise<"passed" | "missing" | "refused" | "unavailable"> {
  const { token, email, ip } = form
  if (!token) return "missing"
  if (token.length > MAX_TOKEN) return "refused"
  try {
    const res = await fetch(`${HOST}/turnstile/v0/siteverify`, {
      method: "POST",
      body: new URLSearchParams({
        secret,
        response: token,
        idempotency_key: await idempotencyKey(token, email),
        ...(ip ? { remoteip: ip } : {}),
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const verdict = (await res.json().catch(() => null)) as Verdict | null
    const codes = Array.isArray(verdict?.["error-codes"]) ? verdict["error-codes"].map(String) : []
    if (!res.ok || !verdict || codes.some((c) => NOT_THE_VISITOR.includes(c)))
      throw new Error(`siteverify answered ${res.status} ${codes.join(", ")}`.trim())
    if (verdict.success !== true) return "refused"
    // Cloudflare's test secrets report neither the real hostname nor the action.
    if (verdict.metadata?.result_with_testing_key === true) return "passed"
    if (hostnames.includes(String(verdict.hostname)) && verdict.action === TURNSTILE_ACTION) return "passed"
    // A real person fails here if the form's widget is set up wrongly, so say what came back.
    console.warn(
      `[turnstile] refused a token for hostname ${JSON.stringify(verdict.hostname)}, action ${JSON.stringify(verdict.action)}; expected ${hostnames.join(" or ")}, "${TURNSTILE_ACTION}"`,
    )
    return "refused"
  } catch (err) {
    console.error("[turnstile] failed:", (err as Error).message)
    return "unavailable"
  }
}
