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
 *   GET  /admin/test/:product            A product's test, step by step (test.ts)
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

import { accessEmail } from "../access"
import { TEST_PATH, testAction, testPage, testsPage } from "./test"
import { productName } from "../config"
import type { Env } from "../env"
import { back, banner } from "../html"
import { json, readForm } from "../http"
import { forgetFile } from "../paypal-file"
import { rememberOrigin } from "../summary"
import { render } from "./layout"
import { addPartner, partnerAction } from "./partner-actions"
import { overview, partnerPage } from "./partners"
import { makePaypalFile, payout, payoutsPage, paypalFile } from "./payouts"
import { reversedPage, unrecordedPage, yearCsv, yearPage } from "./reports"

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
