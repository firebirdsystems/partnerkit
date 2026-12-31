/**
 * The Worker's routes and its daily run. The package entry is index.ts, whose createProgram sets the
 * program they need.
 */

import { handleAdmin } from "./admin/routes"
import { handleApply } from "./apply"
import { sweep } from "./commissions"
import { CONNECT_PATH, clearGrants, handleConnect } from "./connect"
import type { Env, ExecutionContext } from "./env"
import { json } from "./http"
import { handleFeed } from "./feed"
import { resumeNotices } from "./notices"
import { resumePayoutEmails } from "./payout-emails"
import { handlePortal } from "./portal"
import { handleProgramInfo, isProgramInfo, sweepRan } from "./program-info"
import { handleProgramPage, isProgramPage, warnIfPageShadowed } from "./program-page"
import { settleRefundTotals } from "./stripe/charges"
import { handleWebhook } from "./stripe/webhook"
import { sendSummary } from "./summary"
import { DAY_MS } from "./time"

/** Fixed routes, which take precedence over the program page. Null if none matches. */
function fixedRoute(req: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> | null {
  const { pathname } = new URL(req.url)
  const webhook = /^\/webhooks\/([a-z][a-z0-9_]*)$/.exec(pathname)?.[1]
  if (req.method === "POST" && webhook) return handleWebhook(req, env, webhook)

  if (pathname === "/admin" || pathname.startsWith("/admin/")) return handleAdmin(req, env, ctx)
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
    // They log their own errors. The summary follows the sweep, to count what has just become payable,
    // and comes before the partner emails, which can use up the requests a run may make.
    await sendSummary(env)
    // Only one queue in a run, for the same reason. They take turns to be first, a day each.
    const queues = [resumePayoutEmails, resumeNotices]
    if (Math.floor(Date.now() / DAY_MS) % 2) queues.reverse()
    for (const resume of queues) if ((await resume(env)) > 0) break
  },
}

export default worker
