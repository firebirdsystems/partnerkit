/** /admin, behind Cloudflare Access. */

import { accessEmail } from "../access"
import { productName } from "../config"
import type { Env, ExecutionContext } from "../env"
import { back, banner } from "../html"
import { json, readForm } from "../http"
import { forgetFile } from "../paypal-file"
import { dropPayoutEmails, retryPayoutEmails } from "../payout-emails"
import { type Route, route } from "../routes"
import { rememberOrigin } from "../summary"
import { IMPORT_FORM_BYTES, IMPORT_PATH, importAction, importPage } from "./import"
import { render } from "./layout"
import { NOTICE_PATH, continueNotice, noticeAction, noticePage, noticesPage } from "./notices"
import { type Field, PARTNER_ACTIONS, type PartnerAction, addPartner, partnerAction } from "./partner-actions"
import { overview, partnerPage } from "./partners"
import { BATCH_FORM_BYTES, BATCH_PATH, batchAction, batchPage, sendEmails } from "./payout-batch"
import { makePaypalFile, payout, payoutsPage, paypalFile } from "./payouts"
import { reversedPage, unrecordedPage, yearCsv, yearPage } from "./reports"
import { resultsCsv, resultsPage } from "./results"
import { TEST_PATH, testAction, testPage, testsPage } from "./test"

interface PageRequest {
  env: Env
  origin: string
  query: URLSearchParams
  /** The message a redirect left for this page. */
  flash: string
}

const PAGES: Route<PageRequest>[] = [
  ["/admin", ({ env, flash }) => overview(env, flash)],
  [/^\/admin\/partners\/(\d+)$/, ({ env, flash }, id) => partnerPage(env, flash, Number(id))],
  [IMPORT_PATH, async () => importPage()],
  ["/admin/payouts", ({ env, flash }) => payoutsPage(env, flash)],
  [BATCH_PATH, ({ env, query }) => batchPage(env, query)],
  ["/admin/payouts.csv", ({ env, query }) => paypalFile(env, query.get("currency"), query.get("at"))],
  ["/admin/campaigns", ({ env, query }) => resultsPage(env, query)],
  ["/admin/campaigns.csv", ({ env, query }) => resultsCsv(env, query)],
  ["/admin/reversed", ({ env, flash }) => reversedPage(env, flash)],
  ["/admin/unrecorded", ({ env }) => unrecordedPage(env)],
  ["/admin/email", ({ env, origin, query, flash }) => noticesPage(env, origin, query, flash)],
  [NOTICE_PATH, ({ env, flash }, id) => noticePage(env, flash, id)],
  ["/admin/test", async ({ env }) => render("Test referrals", await testsPage(env))],
  [
    TEST_PATH,
    async ({ env, flash }, product) => {
      const body = await testPage(env, product)
      return body === null
        ? new Response("Not found", { status: 404 })
        : render(`Test ${productName(product)}`, flash + body)
    },
  ],
  ["/admin/year", ({ env, query }) => yearPage(env, query.get("year"))],
  ["/admin/year.csv", ({ env, query }) => yearCsv(env, query.get("year"))],
]

interface FormRequest {
  env: Env
  ctx: ExecutionContext
  origin: string
  /** The signed-in admin's email. */
  admin: string
  field: Field
}

const partnerRoute = (action: PartnerAction): Route<FormRequest> => [
  new RegExp(`^/admin/partners/(\\d+)/${action}$`),
  ({ env, origin, field }, id) => partnerAction(env, origin, Number(id), action, field),
]

const FORMS: Route<FormRequest>[] = [
  ["/admin/partners", ({ env, origin, field }) => addPartner(env, origin, field)],
  [IMPORT_PATH, ({ env, field }) => importAction(env, field)],
  ...PARTNER_ACTIONS.map(partnerRoute),
  ["/admin/payouts", ({ env, origin, admin, field }) => payout(env, origin, field, admin)],
  [BATCH_PATH, ({ env, ctx, admin, field }) => batchAction(env, ctx, admin, field)],
  [
    "/admin/payouts/emails",
    async ({ env, ctx, field }) => {
      if (field("step") === "drop") {
        await dropPayoutEmails(env)
        return back("/admin/payouts", "msg", "Those emails won't be sent.")
      }
      if (field("step") === "retry") await retryPayoutEmails(env)
      return sendEmails(env, ctx, "Done.")
    },
  ],
  ["/admin/payouts/file", ({ env, field }) => makePaypalFile(env, field("currency"))],
  [
    "/admin/payouts/forget",
    async ({ env, field }) => {
      await forgetFile(env, field("currency").toLowerCase(), field("at"))
      return back("/admin/payouts", "msg", "Forgot the file. Its balances can go in a new one.")
    },
  ],
  ["/admin/email", ({ env, ctx, admin, field }) => noticeAction(env, ctx, admin, field)],
  [NOTICE_PATH, ({ env, ctx, field }, id) => continueNotice(env, ctx, id, field("step"))],
  [TEST_PATH, ({ env, field }, product) => testAction(env, product, field("action"))],
]

/** The forms that can be longer than readForm allows. */
const FORM_BYTES: Record<string, number> = { [BATCH_PATH]: BATCH_FORM_BYTES, [IMPORT_PATH]: IMPORT_FORM_BYTES }

export async function handleAdmin(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (!env.DB || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return json({ error: "Not configured." }, 503)
  const admin = await accessEmail(req, env).catch((err) => {
    console.error("[admin] Access check failed:", (err as Error).message)
    return null
  })
  if (!admin) return new Response("Forbidden", { status: 403 })

  const url = new URL(req.url)
  const path = url.pathname.replace(/\/+$/, "") || "/"

  if (req.method === "GET") {
    await rememberOrigin(env, url.origin)
    return route(PAGES, path, { env, origin: url.origin, query: url.searchParams, flash: banner(req, url) })
  }
  if (req.method === "POST") {
    // The Access cookie is sent with a form posted from another site, so require this origin.
    const field = await readForm(req, [url.origin], FORM_BYTES[path])
    if (field instanceof Response) return field
    return route(FORMS, path, { env, ctx, origin: url.origin, admin, field })
  }
  return new Response("Method not allowed", { status: 405 })
}
