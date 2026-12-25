/**
 * The Worker's routes. The package entry is index.ts, whose createProgram sets the program
 * these routes need.
 *
 *   POST /webhooks/<product id>    Stripe events from that product's Stripe account
 *   GET|POST /admin/*              Admin, behind Cloudflare Access
 *   GET|POST /portal/*             The partner portal, behind a magic-link login
 *   GET /feed/v1/*                 The partner feed, behind a bearer token or a site's grant
 *   POST|DELETE /connect/v1/grants A site the config allows asking a partner, or giving a grant up
 *   POST /apply                    The application form on the program page
 *   GET /.well-known/partner-program.json, partner-program-status.json
 *                                  The program's public description and status
 *   GET <programPath>, <programPath>/thanks
 *                                  The built-in program page, served only when the config's
 *                                  site is this service. programPath defaults to "/partners".
 *   GET /                          Redirects to /portal
 *   (daily cron)                   Held commissions past their hold become payable; once a week,
 *                                  the owner is emailed what is waiting for them
 *   PartnerLookup (RPC entrypoint) Which partner a ?ref= code names, for product sites
 *                                  over a service binding
 */

import { handleAdmin } from "./admin/routes"
import { handleApply } from "./apply"
import { sweep } from "./commissions"
import { CONNECT_PATH, clearGrants, handleConnect } from "./connect"
import type { Env, ExecutionContext } from "./env"
import { json } from "./http"
import { handleFeed } from "./feed"
import { handlePortal } from "./portal"
import { handleProgramInfo, isProgramInfo, sweepRan } from "./program-info"
import { handleProgramPage, isProgramPage, warnIfPageShadowed } from "./program-page"
import { settleRefundTotals } from "./stripe/charges"
import { handleWebhook } from "./stripe/webhook"
import { sendSummary } from "./summary"

/** The response for one of the service's fixed routes, which take precedence over the program page, or null. */
function fixedRoute(req: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> | null {
  const { pathname } = new URL(req.url)
  const webhook = /^\/webhooks\/([a-z][a-z0-9_]*)$/.exec(pathname)?.[1]
  if (req.method === "POST" && webhook) return handleWebhook(req, env, webhook)

  if (pathname === "/admin" || pathname.startsWith("/admin/")) return handleAdmin(req, env)
  if (pathname === "/portal" || pathname.startsWith("/portal/")) return handlePortal(req, env, ctx)
  if (pathname.startsWith("/feed/v1/")) return handleFeed(req, env, ctx)
  if (pathname === CONNECT_PATH) return handleConnect(req, env, ctx)
  if (req.method === "POST" && pathname === "/apply") return handleApply(req, env, ctx)
  if (isProgramInfo(pathname)) return handleProgramInfo(req, env)
  return null
}

const worker = {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(req.url)
    const fixed = fixedRoute(req, env, ctx)
    if (fixed) {
      // A programPath that collides with a fixed route never shows the page, so log a warning.
      warnIfPageShadowed(req, env)
      return fixed
    }
    if (isProgramPage(req, env)) return handleProgramPage(req, env)

    if (req.method === "GET" && pathname === "/") return Response.redirect(`${new URL(req.url).origin}/portal`, 302)

    return json({ error: "Not found." }, 404)
  },

  // Rethrown so a failed sweep shows as a failed cron run, not only in the logs.
  async scheduled(_controller: unknown, env: Env, _ctx: ExecutionContext): Promise<void> {
    if (!env.DB) return
    try {
      // First, so a commission whose refund total was a guess can become payable in the same run.
      await settleRefundTotals(env)
      const n = await sweep(env)
      if (n > 0) console.log(`[sweep] ${n} commission(s) now payable`)
      await sweepRan(env)
      await clearGrants(env)
    } catch (err) {
      console.error("[sweep] failed:", (err as Error).message)
      throw err
    }
    // After the sweep, so it counts what has just become payable. It logs its own errors.
    await sendSummary(env)
  },
}

export default worker
